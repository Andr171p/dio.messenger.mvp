from pydantic import Field, PositiveFloat, PositiveInt, SecretStr, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class ScheduledWorkerConfig(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="SCHEDULED_", hide_input_in_errors=True)

    iam_enabled: bool = False
    iam_username: str = ""
    iam_password: SecretStr = SecretStr("")
    poll_interval: PositiveFloat = Field(default=1.0)
    batch_size: PositiveInt = Field(default=20)

    @model_validator(mode="after")
    def check_credentials(self):
        if self.iam_enabled and not (self.iam_username.strip() and self.iam_password.get_secret_value()):
            raise ValueError("Set SCHEDULED_IAM_USERNAME and SCHEDULED_IAM_PASSWORD for author verification.")
        return self
