"""Object storage abstraction: local disk for development, S3-compatible for production.

Originals are written once under `originals/` and never rewritten. Renders, proxies and
thumbnails are derived files and live under their own prefixes.
"""
import hashlib
import hmac
import os
import shutil
import time
from pathlib import Path
from typing import BinaryIO, Optional

from app.config import get_settings


class Storage:
    def put_file(self, local_path: str, key: str, content_type: str = "application/octet-stream") -> None: ...
    def get_to_path(self, key: str, local_path: str) -> str: ...
    def local_path(self, key: str) -> Optional[str]: ...
    def exists(self, key: str) -> bool: ...
    def delete(self, key: str) -> None: ...
    def signed_url(self, key: str, expires_s: int = 900, filename: Optional[str] = None) -> str: ...
    def open(self, key: str) -> BinaryIO: ...


class LocalStorage(Storage):
    def __init__(self, root: str):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _path(self, key: str) -> Path:
        p = (self.root / key).resolve()
        if self.root not in p.parents:
            raise ValueError("Invalid storage key")
        return p

    def put_file(self, local_path, key, content_type="application/octet-stream"):
        dest = self._path(key)
        if key.startswith("originals/") and dest.exists():
            raise FileExistsError("Originals are immutable and cannot be overwritten")
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(local_path, dest)
        if key.startswith("originals/"):
            os.chmod(dest, 0o444)  # read-only on disk

    def get_to_path(self, key, local_path):
        shutil.copyfile(self._path(key), local_path)
        return local_path

    def local_path(self, key):
        return str(self._path(key))

    def exists(self, key):
        return self._path(key).exists()

    def delete(self, key):
        p = self._path(key)
        if p.exists():
            os.chmod(p, 0o644)
            p.unlink()

    def open(self, key):
        return open(self._path(key), "rb")

    def signed_url(self, key, expires_s=900, filename=None):
        s = get_settings()
        # the same link for a whole period (valid for expires_s..2×expires_s): a list refresh must not hand the
        # monitor a "new" video every few seconds, which makes the player reload it
        exp = (int(time.time()) // expires_s + 2) * expires_s
        sig = sign_download(key, exp)
        return f"{s.public_api_url}{s.api_prefix}/files/download?key={key}&exp={exp}&sig={sig}"


def sign_download(key: str, exp: int) -> str:
    msg = f"{key}:{exp}".encode()
    return hmac.new(get_settings().secret_key.encode(), msg, hashlib.sha256).hexdigest()


def verify_download(key: str, exp: int, sig: str) -> bool:
    return exp >= time.time() and hmac.compare_digest(sign_download(key, exp), sig)


class S3Storage(Storage):
    def __init__(self):
        import boto3

        s = get_settings()
        self.bucket = s.s3_bucket
        self.client = boto3.client(
            "s3", endpoint_url=s.s3_endpoint_url, region_name=s.s3_region,
            aws_access_key_id=s.s3_access_key_id, aws_secret_access_key=s.s3_secret_access_key,
        )

    def put_file(self, local_path, key, content_type="application/octet-stream"):
        if key.startswith("originals/") and self.exists(key):
            raise FileExistsError("Originals are immutable and cannot be overwritten")
        # upload_file uses multipart automatically for large files
        self.client.upload_file(local_path, self.bucket, key, ExtraArgs={"ContentType": content_type,
                                                                          "ServerSideEncryption": "AES256"})

    def get_to_path(self, key, local_path):
        self.client.download_file(self.bucket, key, local_path)
        return local_path

    def local_path(self, key):
        return None

    def exists(self, key):
        try:
            self.client.head_object(Bucket=self.bucket, Key=key)
            return True
        except Exception:
            return False

    def delete(self, key):
        self.client.delete_object(Bucket=self.bucket, Key=key)

    def open(self, key):
        return self.client.get_object(Bucket=self.bucket, Key=key)["Body"]

    def signed_url(self, key, expires_s=900, filename=None):
        params = {"Bucket": self.bucket, "Key": key}
        if filename:
            params["ResponseContentDisposition"] = f'attachment; filename="{filename}"'
        return self.client.generate_presigned_url("get_object", Params=params, ExpiresIn=expires_s)


_storage: Optional[Storage] = None


def get_storage() -> Storage:
    global _storage
    if _storage is None:
        s = get_settings()
        _storage = S3Storage() if s.storage_backend == "s3" else LocalStorage(s.storage_local_root)
    return _storage


def ensure_local(key: str, work_subdir: str) -> str:
    """Return a local filesystem path for a stored object (downloads from S3 if needed)."""
    st = get_storage()
    lp = st.local_path(key)
    if lp:
        return lp
    dest = Path(get_settings().work_dir) / work_subdir / Path(key).name
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.exists():
        st.get_to_path(key, str(dest))
    return str(dest)
