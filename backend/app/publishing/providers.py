"""Social platform providers (official APIs only).

Implemented: YouTube (OAuth 2.0 + YouTube Data API v3 resumable upload + statistics), and Facebook Pages +
Instagram Reels (one Meta app, Facebook Login + Graph API resumable uploads).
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
    public_only = False  # the platform has no private/unlisted posts
    requirements = ""
    media = {}

    def status(self) -> Dict[str, Any]:
        return {"platform": self.platform, "name": self.display, "available": self.available and self.configured(),
                "implemented": self.available, "configured": self.configured(), "requirements": self.requirements,
                "media": self.media, "public_only": self.public_only}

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


GRAPH_VERSION = "v27.0"
GRAPH = f"https://graph.facebook.com/{GRAPH_VERSION}"


def _graph_error(r: httpx.Response, what: str) -> ProviderError:
    try:
        e = r.json().get("error", {})
        msg, code = e.get("message") or r.text[:300], e.get("code")
    except ValueError:
        msg, code = r.text[:300], None
    if code == 190:  # expired or revoked sign-in
        return ProviderError(f"{what}: the Facebook sign-in has expired or was removed. Press Reconnect in Settings.")
    if code in (10, 200) or (isinstance(code, int) and 200 <= code < 300):
        return ProviderError(f"{what}: Facebook refused the permission ({msg}). Press Reconnect and allow every permission.")
    return ProviderError(f"{what}: {msg}")


class MetaProvider(Provider):
    """Facebook Pages and Instagram professional accounts through one Meta app.

    While the Meta app is in Development mode it works, without App Review, for people who have a role on the
    app (the owner), and Facebook allows http://localhost sign-in return addresses. Page access tokens made from
    a long-lived user token do not expire; uploading to a Facebook Page also uses the 60-day user token."""
    available = True
    public_only = True

    def __init__(self, platform: str, display: str, scopes: List[str], requirements: str, media: Dict[str, Any]):
        self.platform, self.display, self.SCOPES, self.requirements, self.media = platform, display, scopes, requirements, media

    def configured(self) -> bool:
        s = get_settings()
        return bool(s.meta_app_id and s.meta_app_secret and (s.meta_config_id or self.platform == "facebook"))

    def redirect_uri(self) -> str:
        s = get_settings()
        base = s.public_api_url.replace("://127.0.0.1", "://localhost")  # Meta allows http only for "localhost"
        return f"{base}{s.api_prefix}/social/{self.platform}/callback"

    def auth_url(self, state: str) -> str:
        s = get_settings()
        q = {"client_id": s.meta_app_id, "redirect_uri": self.redirect_uri(), "state": state, "response_type": "code"}
        if s.meta_config_id:
            q["config_id"] = s.meta_config_id  # Facebook Login for Business: the permissions live in the configuration
        else:
            q["scope"] = ",".join(self.SCOPES)
        return f"https://www.facebook.com/{GRAPH_VERSION}/dialog/oauth?" + urlencode(q)

    def exchange(self, code: str) -> Dict[str, Any]:
        s = get_settings()
        r = httpx.get(f"{GRAPH}/oauth/access_token", params={
            "client_id": s.meta_app_id, "client_secret": s.meta_app_secret, "redirect_uri": self.redirect_uri(),
            "code": code}, timeout=30)
        if r.status_code != 200:
            raise _graph_error(r, "Facebook sign-in failed")
        short = r.json()["access_token"]
        r = httpx.get(f"{GRAPH}/oauth/access_token", params={
            "grant_type": "fb_exchange_token", "client_id": s.meta_app_id, "client_secret": s.meta_app_secret,
            "fb_exchange_token": short}, timeout=30)
        if r.status_code != 200:
            raise _graph_error(r, "Facebook sign-in failed")
        tok = r.json()
        return {"user_token": tok["access_token"], "user_expires_at": time.time() + int(tok.get("expires_in", 5184000)),
                "scope": ""}

    def _pages(self, tokens: Dict[str, Any]) -> List[Dict[str, Any]]:
        fields = "id,name,access_token,tasks,instagram_business_account{id,username}"
        r = httpx.get(f"{GRAPH}/me/accounts", params={"fields": fields, "limit": 100, "access_token": tokens["user_token"]},
                      timeout=30)
        if r.status_code != 200:
            raise _graph_error(r, "Could not read your Facebook Pages")
        return r.json().get("data", [])

    def accounts(self, tokens: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Every account this sign-in can post to: one Facebook Page, or one Instagram account, per entry."""
        out = []
        for pg in self._pages(tokens):
            base = {"page_id": pg["id"], "page_token": pg["access_token"], "user_token": tokens["user_token"],
                    "user_expires_at": tokens["user_expires_at"]}
            if self.platform == "facebook":
                if pg.get("tasks") and "CREATE_CONTENT" not in pg["tasks"]:
                    continue
                out.append({"external_id": pg["id"], "account_name": pg["name"], "tokens": base})
            elif pg.get("instagram_business_account"):
                ig = pg["instagram_business_account"]
                out.append({"external_id": ig["id"], "account_name": f"@{ig.get('username') or ig['id']}",
                            "tokens": {**base, "ig_id": ig["id"]}})
        if not out:
            raise ProviderError(
                "No Facebook Page was shared with CoreGrow. Press Connect again and tick your Page." if self.platform == "facebook"
                else "No Instagram professional account was found. In the Instagram app, switch to a professional "
                     "(Business or Creator) account and link it to your Facebook Page, then press Connect again and tick both.")
        return out

    def refresh(self, tokens: Dict[str, Any]) -> Dict[str, Any]:
        return tokens  # Page tokens don't expire; an expired user token gives a clear "Reconnect" error when used

    def publish(self, tokens: Dict[str, Any], video_path: str, meta: Dict[str, Any]) -> Dict[str, Any]:
        tags = " ".join(f"#{t}" for t in meta.get("tags", []) if t)
        text = "\n\n".join(x for x in (meta.get("description") or "", tags) if x.strip())
        return self._publish_facebook(tokens, video_path, meta, text) if self.platform == "facebook" \
            else self._publish_instagram(tokens, video_path, meta, text)

    def _publish_facebook(self, tokens: Dict[str, Any], video_path: str, meta: Dict[str, Any], text: str) -> Dict[str, Any]:
        if tokens.get("user_expires_at", 0) < time.time():
            raise ProviderError("The Facebook sign-in has expired (Facebook asks every 60 days). Press Reconnect in Settings.")
        s = get_settings()
        size = os.path.getsize(video_path)
        r = httpx.post(f"{GRAPH}/{s.meta_app_id}/uploads", params={
            "file_name": os.path.basename(video_path), "file_length": size, "file_type": "video/mp4",
            "access_token": tokens["user_token"]}, timeout=60)
        if r.status_code != 200:
            raise _graph_error(r, "Facebook rejected the upload")
        session = r.json()["id"]  # "upload:<id>"
        with open(video_path, "rb") as fh:
            r = httpx.post(f"{GRAPH}/{session}", content=fh, timeout=1800,
                           headers={"Authorization": f"OAuth {tokens['user_token']}", "file_offset": "0"})
        if r.status_code != 200 or "h" not in r.json():
            raise _graph_error(r, "Facebook upload failed")
        r = httpx.post(f"https://graph-video.facebook.com/{GRAPH_VERSION}/{tokens['page_id']}/videos", data={
            "access_token": tokens["page_token"], "title": (meta.get("title") or "")[:255], "description": text[:5000],
            "fbuploader_video_file_chunk": r.json()["h"]}, timeout=300)
        if r.status_code != 200 or not r.json().get("id"):
            raise _graph_error(r, "Facebook did not publish the video")
        vid = r.json()["id"]
        return {"platform_post_id": vid, "url": f"https://www.facebook.com/{tokens['page_id']}/videos/{vid}"}

    def _publish_instagram(self, tokens: Dict[str, Any], video_path: str, meta: Dict[str, Any], text: str,
                           wait: float = 15, timeout: float = 1200) -> Dict[str, Any]:
        ig, tok = tokens["ig_id"], tokens["page_token"]
        caption = "\n\n".join(x for x in ((meta.get("title") or "").strip(), text) if x)[:2200]
        r = httpx.post(f"{GRAPH}/{ig}/media", data={"media_type": "REELS", "upload_type": "resumable",
                                                     "caption": caption, "access_token": tok}, timeout=60)
        if r.status_code != 200:
            raise _graph_error(r, "Instagram rejected the Reel")
        cid = r.json()["id"]
        with open(video_path, "rb") as fh:
            r = httpx.post(f"https://rupload.facebook.com/ig-api-upload/{GRAPH_VERSION}/{cid}", content=fh, timeout=1800,
                           headers={"Authorization": f"OAuth {tok}", "offset": "0",
                                    "file_size": str(os.path.getsize(video_path))})
        if r.status_code != 200:
            raise _graph_error(r, "Instagram upload failed")
        end = time.time() + timeout
        while True:  # Instagram processes the video before it can be published
            r = httpx.get(f"{GRAPH}/{cid}", params={"fields": "status_code,status", "access_token": tok}, timeout=30)
            if r.status_code != 200:
                raise _graph_error(r, "Could not check the Instagram upload")
            st = r.json().get("status_code")
            if st == "FINISHED":
                break
            if st in ("ERROR", "EXPIRED"):
                raise ProviderError(f"Instagram could not process the video: {r.json().get('status') or st}. Reels need "
                                    "an MP4 (H.264, AAC) of 3 seconds to 15 minutes, ideally 9:16.")
            if time.time() > end:
                raise ProviderError("Instagram is still processing the video after 20 minutes; the post was NOT published.")
            time.sleep(wait)
        r = httpx.post(f"{GRAPH}/{ig}/media_publish", data={"creation_id": cid, "access_token": tok}, timeout=60)
        if r.status_code != 200 or not r.json().get("id"):
            raise _graph_error(r, "Instagram did not publish the Reel")
        mid = r.json()["id"]
        link = httpx.get(f"{GRAPH}/{mid}", params={"fields": "permalink", "access_token": tok}, timeout=30)
        url = link.json().get("permalink") if link.status_code == 200 else None
        return {"platform_post_id": mid, "url": url or "https://www.instagram.com/"}


class PendingProvider(Provider):
    def __init__(self, platform: str, display: str, requirements: str, media: Dict[str, Any]):
        self.platform, self.display, self.requirements, self.media = platform, display, requirements, media


PROVIDERS: Dict[str, Provider] = {
    "youtube": YouTubeProvider(),
    "facebook": MetaProvider("facebook", "Facebook", ["pages_show_list", "pages_read_engagement", "pages_manage_posts"],
                             "A Meta app (developers.facebook.com) with Facebook Login; set it up in Settings → AI & connections.",
                             {"max_seconds": 14400, "formats": ["mp4"]}),
    "instagram": MetaProvider("instagram", "Instagram", ["pages_show_list", "pages_read_engagement", "instagram_basic",
                                                         "instagram_content_publish"],
                              "An Instagram professional account linked to a Facebook Page, and a Meta app with Facebook "
                              "Login for Business; set it up in Settings → AI & connections.",
                              {"reels_max_seconds": 900, "aspect": "9:16 preferred"}),
    "tiktok": PendingProvider("tiktok", "TikTok", "TikTok for Developers app with the Content Posting API (Direct Post) "
                              "approved after audit.", {"max_seconds": 600, "aspect": "9:16 preferred"}),
    "linkedin": PendingProvider("linkedin", "LinkedIn", "LinkedIn app with Community Management API / w_member_social access.", {}),
}


def get_provider(platform: str) -> Provider:
    p = PROVIDERS.get(platform)
    if not p:
        raise ProviderError(f"Unsupported platform '{platform}'")
    return p
