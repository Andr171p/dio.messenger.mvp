from base64 import urlsafe_b64decode, urlsafe_b64encode

from cryptography.hazmat.primitives.asymmetric.ec import (
    SECP256R1,
    EllipticCurvePrivateKey,
    derive_private_key,
    generate_private_key,
)
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class PushConfig(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="WEB_PUSH_", env_file=".env", extra="ignore")
    public_key: str = ""
    allow_preview: bool = False


class WorkerConfig(PushConfig):
    private_key: SecretStr = SecretStr("")
    subject: str = ""

    def validate_keys(self) -> None:
        try:
            raw = urlsafe_b64decode(self.private_key.get_secret_value() + "==")
            key = derive_private_key(int.from_bytes(raw), SECP256R1())
            if len(raw) != SECP256R1().key_size // 8 or public_key(key) != self.public_key:
                raise ValueError
        except ValueError:
            raise RuntimeError("Invalid Web Push VAPID key pair") from None
        if not self.subject.startswith(("https://", "mailto:")):
            raise RuntimeError("Expected a VAPID contact URI")


def encode(data: bytes) -> str:
    return urlsafe_b64encode(data).decode("ascii").rstrip("=")


def public_key(key: EllipticCurvePrivateKey) -> str:
    return encode(key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint))


def generate_keys() -> tuple[str, str]:
    key = generate_private_key(SECP256R1())
    return public_key(key), encode(key.private_numbers().private_value.to_bytes(32))
