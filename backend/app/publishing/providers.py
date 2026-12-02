"""Social platform providers (official APIs only).

Implemented: YouTube (OAuth 2.0 + YouTube Data API v3 resumable upload + statistics).
The other platforms are declared with their requirements but report `available=False`
until their official API apps are approved and implemented — they never pretend to post.
A post is marked published only when the platform returns the created resource id.
"""
import os
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import urlencode

import httpx

from app.config import get_settings


class ProviderError(RuntimeError):
    pass


class Provider:
    platform = ""
    display = ""
    available = False
    requirements = ""
    media = {}

    def status(self) -> Dict[str, Any]:
        return {"platform": self.platform, "name": self.display, "available": self.available and self.configured(),
                "implemented": self.available, "configured": self.configured(), "requirements": self.requirements,
                "media": self.media}

    def configured(self) -> bool:
        return False


class YouTubeProvider(Provider):
    platform, display, available = "youtube", "YouTube", True
    requirements = ("Google Cloud project with YouTube Data API v3 enabled, OAuth client (web) with redirect "
                    "{PUBLIC_API_URL}/api/v1/social/youtube/callback; set GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET. "
                    "Unverified apps can only upload as private until Google completes an audit.")
    media = {"max_bytes": 256 * 1024**3, "max_resolution": "8K", "formats": ["mp4", "mov"], "title_max": 100, "description_max": 5000}
    SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"]

    def configured(self) -> bool:
        s = get_settings()
        return bool(s.google_client_id and s.google_client_secret)

    def redirect_uri(self) -> str:
        s = get_settings()
        return f"{s.public_api_url}{s.api_prefix}/social/youtube/callback"

    def auth_url(self, state: str) -> str:
        s = get_settings()
        q = {"client_id": s.google_client_id, "redirect_uri": self.redirect_uri(), "response_type": "code",
             "scope": " ".join(self.SCOPES), "access_type": "offline", "prompt": "consent", "state": state,
             "include_granted_scopes": "true"}
        return "https://accounts.google.com/o/oauth2/v2/auth?" + urlencode(q)

    def exchange(self, code: str) -> Dict[str, Any]:
        s = get_settings()
        r = httpx.post("https://oauth2.googleapis.com/token", data={
            "code": code, "client_id": s.google_client_id, "client_secret": s.google_client_secret,
            "redirect_uri": self.redirect_uri(), "grant_type": "authorization_code"}, timeout=30)
        if r.status_code != 200:
            raise ProviderError(f"Google token exchange failed: {r.text[:300]}")
        tok = r.json()
        tok["expires_at"] = time.time() + int(tok.get("expires_in", 3600)) - 60
        return tok

    def refresh(self, tokens: Dict[str, Any]) -> Dict[str, Any]:
        if tokens.get("expires_at", 0) > time.time():
            return tokens
        s = get_settings()
        r = httpx.post("https://oauth2.googleapis.com/token", data={
            "client_id": s.google_client_id, "client_secret": s.google_client_secret,
            "refresh_token": tokens.get("refresh_token"), "grant_type": "refresh_token"}, timeout=30)
        if r.status_code != 200:
            raise ProviderError("YouTube authorisation expired; reconnect the account in Settings")
        new = r.json()
        tokens.update(access_token=new["access_token"], expires_at=time.time() + int(new.get("expires_in", 3600)) - 60)
        return tokens

    def account_info(self, tokens: Dict[str, Any]) -> Dict[str, str]:
        r = httpx.get("https://www.googleapis.com/youtube/v3/channels", params={"part": "snippet", "mine": "true"},
                      headers={"Authorization": f"Bearer {tokens['access_token']}"}, timeout=30)
        if r.status_code != 200 or not r.json().get("items"):
            raise ProviderError("Could not read the YouTube channel for this Google account")
        ch = r.json()["items"][0]
        return {"external_id": ch["id"], "account_name": ch["snippet"]["title"]}

    def publish(self, tokens: Dict[str, Any], video_path: str, meta: Dict[str, Any]) -> Dict[str, Any]:
        size = os.path.getsize(video_path)
        body = {"snippet": {"title": (meta.get("title") or "Untitled")[:100],
                            "description": (meta.get("description") or "")[:5000],
                            "tags": meta.get("tags", [])[:30], "categoryId": str(meta.get("category_id", "22"))},
                "status": {"privacyStatus": meta.get("privacy", "private"), "selfDeclaredMadeForKids": False}}
        h = {"Authorization": f"Bearer {tokens['access_token']}", "X-Upload-Content-Type": "video/*",
             "X-Upload-Content-Length": str(size)}
        init = httpx.post("https://www.googleapis.com/upload/youtube/v3/videos",
                          params={"uploadType": "resumable", "part": "snippet,status"}, json=body, headers=h, timeout=60)
        if init.status_code != 200:
            raise ProviderError(f"YouTube rejected the upload: {init.text[:400]}")
        url = init.headers["Location"]
        chunk = 64 * 1024 * 1024
        sent = 0
        with open(video_path, "rb") as fh, httpx.Client(timeout=600) as c:
            while sent < size:
                data = fh.read(chunk)
                end = sent + len(data) - 1
                r = c.put(url, content=data, headers={"Content-Range": f"bytes {sent}-{end}/{size}",
                                                      "Authorization": f"Bearer {tokens['access_token']}"})
                if r.status_code in (200, 201):
                    vid = r.json()["id"]
                    return {"platform_post_id": vid, "url": f"https://www.youtube.com/watch?v={vid}"}
                if r.status_code != 308:
                    raise ProviderError(f"YouTube upload failed ({r.status_code}): {r.text[:300]}")
                rng = r.headers.get("Range")
                sent = int(rng.split("-")[1]) + 1 if rng else 0
                fh.seek(sent)
        raise ProviderError("YouTube upload ended without confirmation; the post was NOT marked published")

    def statistics(self, tokens: Dict[str, Any], video_ids: List[str]) -> Dict[str, Dict[str, int]]:
        out: Dict[str, Dict[str, int]] = {}
        for i in range(0, len(video_ids), 50):
            r = httpx.get("https://www.googleapis.com/youtube/v3/videos",
                          params={"part": "statistics", "id": ",".join(video_ids[i:i + 50])},
                          headers={"Authorization": f"Bearer {tokens['access_token']}"}, timeout=30)
            if r.status_code != 200:
                raise ProviderError(f"YouTube statistics request failed: {r.text[:200]}")
            for it in r.json().get("items", []):
                st = it.get("statistics", {})
                out[it["id"]] = {"views": int(st.get("viewCount", 0)), "likes": int(st.get("likeCount", 0)),
                                 "comments": int(st.get("commentCount", 0))}
        return out


class PendingProvider(Provider):
    def __init__(self, platform: str, display: str, requirements: str, media: Dict[str, Any]):
        self.platform, self.display, self.requirements, self.media = platform, display, requirements, media


PROVIDERS: Dict[str, Provider] = {
    "youtube": YouTubeProvider(),
    "tiktok": PendingProvider("tiktok", "TikTok", "TikTok for Developers app with the Content Posting API (Direct Post) "
                              "approved after audit.", {"max_seconds": 600, "aspect": "9:16 preferred"}),
    "instagram": PendingProvider("instagram", "Instagram", "Instagram professional account linked to a Facebook Page; Meta app "
                                 "with instagram_content_publish permission (App Review).", {"reels_max_seconds": 900, "aspect": "9:16 / 4:5 / 1:1"}),
    "facebook": PendingProvider("facebook", "Facebook", "Meta app with pages_manage_posts + publish_video (App Review).", {}),
    "linkedin": PendingProvider("linkedin", "LinkedIn", "LinkedIn app with Community Management API / w_member_social access.", {}),
}


def get_provider(platform: str) -> Provider:
    p = PROVIDERS.get(platform)
    if not p:
        raise ProviderError(f"Unsupported platform '{platform}'")
    return p
