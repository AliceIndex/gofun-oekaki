import os
import aws_cdk as cdk

from gofun_oekaki_stack import GofunOekakiStack


app = cdk.App()

env = cdk.Environment(
    account=os.environ.get("CDK_DEFAULT_ACCOUNT"),
    region=os.environ.get("CDK_DEFAULT_REGION", "ap-northeast-1"),
)

GofunOekakiStack(app, "GofunOekakiStack", env=env)
app.synth()
