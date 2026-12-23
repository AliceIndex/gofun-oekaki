from pathlib import Path

import aws_cdk as cdk
from aws_cdk import (
    CfnOutput,
    CfnParameter,
    Duration,
    RemovalPolicy,
    Stack,
    aws_apigatewayv2 as apigw,
    aws_apigatewayv2_integrations as apigw_integrations,
    aws_budgets as budgets,
    aws_dynamodb as dynamodb,
    aws_lambda as lambda_,
    aws_logs as logs,
    aws_s3 as s3,
)
from constructs import Construct


class GofunOekakiStack(Stack):
    """Minimal serverless stack for the 5-minute family/friends drawing game."""

    def __init__(self, scope: Construct, construct_id: str, **kwargs) -> None:
        super().__init__(scope, construct_id, **kwargs)

        # Passcode is passed at deploy time via --parameters Passcode=... (never committed)
        passcode_param = CfnParameter(
            self,
            "Passcode",
            type="String",
            no_echo=True,
            min_length=1,
            description="Shared passcode checked via X-Passcode header.",
        )

        allowed_origins = self.node.try_get_context("allowedOrigins") or ["*"]
        budget_alert_email = self.node.try_get_context("budgetAlertEmail") or ""

        # DynamoDB single-table (fixed 1 room: PK = PROMPT | ART, SK = <createdAt>#<id>)
        table = dynamodb.Table(
            self,
            "GameTable",
            partition_key=dynamodb.Attribute(name="PK", type=dynamodb.AttributeType.STRING),
            sort_key=dynamodb.Attribute(name="SK", type=dynamodb.AttributeType.STRING),
            billing_mode=dynamodb.BillingMode.PAY_PER_REQUEST,
            removal_policy=RemovalPolicy.RETAIN,
        )

        # Private S3 bucket (no time-based auto deletion; free-tier guardrails enforced in Lambda)
        bucket = s3.Bucket(
            self,
            "ArtBucket",
            block_public_access=s3.BlockPublicAccess.BLOCK_ALL,
            encryption=s3.BucketEncryption.S3_MANAGED,
            enforce_ssl=True,
            removal_policy=RemovalPolicy.RETAIN,
            cors=[
                s3.CorsRule(
                    allowed_methods=[s3.HttpMethods.PUT, s3.HttpMethods.GET],
                    allowed_origins=allowed_origins,
                    allowed_headers=["Content-Type"],
                    max_age=3600,
                )
            ],
        )

        # Explicit CloudWatch Log Group with bounded retention
        log_group = logs.LogGroup(
            self,
            "ApiLambdaLogs",
            retention=logs.RetentionDays.TWO_WEEKS,
            removal_policy=RemovalPolicy.DESTROY,
        )

        backend_path = str(Path(__file__).resolve().parent.parent / "backend")

        api_fn = lambda_.Function(
            self,
            "ApiFunction",
            runtime=lambda_.Runtime.PYTHON_3_12,
            handler="handler.lambda_handler",
            code=lambda_.Code.from_asset(
                backend_path,
                exclude=["tests", "tests/**", "__pycache__", "**/__pycache__"],
            ),
            timeout=Duration.seconds(10),
            memory_size=256,
            log_group=log_group,
            environment={
                "TABLE_NAME": table.table_name,
                "BUCKET_NAME": bucket.bucket_name,
                "APP_PASSCODE": passcode_param.value_as_string,
                "MAX_ART_COUNT": str(self.node.try_get_context("maxArtCount") or "1000"),
                "MAX_IMAGE_BYTES": str(self.node.try_get_context("maxImageBytes") or "1048576"),
                "LOCK_TIMEOUT_SECONDS": str(self.node.try_get_context("lockTimeoutSeconds") or "900"),
                "DRAW_DURATION_SECONDS": str(self.node.try_get_context("drawDurationSeconds") or "300"),
                "PUT_URL_EXPIRES_SECONDS": str(self.node.try_get_context("putUrlExpiresSeconds") or "600"),
                "GET_URL_EXPIRES_SECONDS": str(self.node.try_get_context("getUrlExpiresSeconds") or "1800"),
                "GALLERY_DEFAULT_LIMIT": str(self.node.try_get_context("galleryDefaultLimit") or "50"),
                "ALLOWED_ORIGIN": allowed_origins[0] if allowed_origins else "*",
            },
        )

        table.grant_read_write_data(api_fn)
        bucket.grant_read_write(api_fn)

        # HTTP API (cheaper than REST API) with CORS for GitHub Pages + X-Passcode header
        http_api = apigw.HttpApi(
            self,
            "GofunOekakiHttpApi",
            api_name="gofun-oekaki-api",
            cors_preflight=apigw.CorsPreflightOptions(
                allow_origins=allowed_origins,
                allow_headers=["Content-Type", "X-Passcode"],
                allow_methods=[
                    apigw.CorsHttpMethod.GET,
                    apigw.CorsHttpMethod.POST,
                    apigw.CorsHttpMethod.OPTIONS,
                ],
                max_age=Duration.hours(1),
            ),
        )

        integration = apigw_integrations.HttpLambdaIntegration(
            "ApiLambdaIntegration",
            handler=api_fn,
        )

        for method, path in [
            (apigw.HttpMethod.POST, "/prompts"),
            (apigw.HttpMethod.POST, "/draw/start"),
            (apigw.HttpMethod.POST, "/draw/submit"),
            (apigw.HttpMethod.GET, "/gallery"),
        ]:
            http_api.add_routes(path=path, methods=[method], integration=integration)

        # Optional AWS Budgets ($1/month) alert when budgetAlertEmail context is provided
        if budget_alert_email:
            budgets.CfnBudget(
                self,
                "MonthlyOneDollarBudget",
                budget=budgets.CfnBudget.BudgetDataProperty(
                    budget_name="gofun-oekaki-monthly-1usd",
                    budget_type="COST",
                    time_unit="MONTHLY",
                    budget_limit=budgets.CfnBudget.SpendProperty(
                        amount=1,
                        unit="USD",
                    ),
                ),
                notifications_with_subscribers=[
                    budgets.CfnBudget.NotificationWithSubscribersProperty(
                        notification=budgets.CfnBudget.NotificationProperty(
                            notification_type="ACTUAL",
                            comparison_operator="GREATER_THAN",
                            threshold=80,
                            threshold_type="PERCENTAGE",
                        ),
                        subscribers=[
                            budgets.CfnBudget.SubscriberProperty(
                                subscription_type="EMAIL",
                                address=budget_alert_email,
                            )
                        ],
                    ),
                    budgets.CfnBudget.NotificationWithSubscribersProperty(
                        notification=budgets.CfnBudget.NotificationProperty(
                            notification_type="ACTUAL",
                            comparison_operator="GREATER_THAN",
                            threshold=100,
                            threshold_type="PERCENTAGE",
                        ),
                        subscribers=[
                            budgets.CfnBudget.SubscriberProperty(
                                subscription_type="EMAIL",
                                address=budget_alert_email,
                            )
                        ],
                    ),
                ],
            )

        CfnOutput(self, "ApiEndpointUrl", value=http_api.api_endpoint)
        CfnOutput(self, "TableName", value=table.table_name)
        CfnOutput(self, "BucketName", value=bucket.bucket_name)
