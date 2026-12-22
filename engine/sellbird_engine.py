#!/usr/bin/env python3
"""
Yepzhi Sell — 15-Minute Autonomous Heartbeat Engine (Sellbird-compatible)
Runs on your Mac or Mini PC with ZERO model API billing.

Heartbeat loop (every 15 min by default):
  Wake -> Quiet hours? -> Heartbeat API -> Deterministic Priority:
    handle_replies > send_approved > write_campaigns > profile > idle
  -> Act -> Log -> Sleep

Safety invariants (Anti-Runaway & Human-in-the-Loop):
  - NEVER sends any email without explicit human approval (status == 'approved').
  - Minimum cycle interval: 300s (default 900s = 15 minutes).
  - Hard max cycles per run (default 96 = 24h) to prevent orphaned infinite loops.
  - Respects remote kill-switch (engine_enabled) and daily send cap.
"""

import argparse
import datetime
import email
import html
import imaplib
import json
import os
import re
import smtplib
import sys
import time
import urllib.error
import urllib.request
from email.header import decode_header
from email.message import EmailMessage
from pathlib import Path


def load_dotenv(env_path: Path) -> None:
    if not env_path.exists():
        return
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


class SellApiClient:
    def __init__(self, base_url: str, engine_token: str):
        self.base_url = base_url.rstrip("/")
        self.engine_token = engine_token

    def request(self, method: str, path: str, payload: dict | None = None) -> dict:
        url = f"{self.base_url}{path}"
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {
            "Content-Type": "application/json",
            "X-Engine-Token": self.engine_token,
            "User-Agent": "YepzhiSellEngine/1.0",
        }
        last_err = None
        for attempt in range(3):
            try:
                req = urllib.request.Request(url, data=data, headers=headers, method=method)
                with urllib.request.urlopen(req, timeout=25) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except urllib.error.HTTPError as e:
                body = e.read().decode("utf-8", errors="replace")
                if e.code in (400, 401, 403, 404, 409):
                    raise RuntimeError(f"HTTP {e.code} on {path}: {body}") from e
                last_err = e
            except Exception as e:
                last_err = e
            time.sleep(2 ** (attempt + 1))
        raise RuntimeError(f"API failed after 3 retries ({path}): {last_err}")


def send_approved_email_smtp(item: dict) -> None:
    host = os.environ.get("SMTP_HOST", "smtp.gmail.com")
    port = int(os.environ.get("SMTP_PORT", "587"))
    user = os.environ.get("SMTP_USER", "").strip()
    pwd = os.environ.get("SMTP_PASS", "").strip()
    from_name = os.environ.get("SMTP_FROM_NAME", "Alberto Yépiz — JóvenesSTEM & stemOS")

    if not user or not pwd:
        raise RuntimeError("SMTP_USER / SMTP_PASS no configurados en .env (usa App Password de Gmail/Workspace).")

    msg = EmailMessage()
    msg["From"] = f"{from_name} <{user}>"
    msg["To"] = item["to_email"]
    msg["Subject"] = item["subject"]
    plain_body = str(item["body"] or "")
    msg.set_content(plain_body)
    escaped = html.escape(plain_body)
    linked = re.sub(
        r'(https?://[^\s<]+)',
        lambda m: f'<a href="{m.group(1)}" style="color:#1d4ed8;text-decoration:underline;">{m.group(1)}</a>',
        escaped,
    )
    html_body = f'<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;font-size:14px;line-height:1.55;color:#0f172a;">{linked.replace(chr(10), "<br>")}</div>'
    msg.add_alternative(html_body, subtype="html")

    with smtplib.SMTP(host, port, timeout=20) as server:
        server.starttls()
        server.login(user, pwd)
        server.send_message(msg)


def _decode_mime(val: str | None) -> str:
    if not val:
        return ""
    parts = decode_header(val)
    out = []
    for chunk, enc in parts:
        if isinstance(chunk, bytes):
            out.append(chunk.decode(enc or "utf-8", errors="replace"))
        else:
            out.append(str(chunk))
    return "".join(out)


def check_imap_replies(client: SellApiClient) -> int:
    user = os.environ.get("SMTP_USER", "").strip()
    pwd = os.environ.get("SMTP_PASS", "").strip()
    imap_host = os.environ.get("IMAP_HOST", "imap.gmail.com")
    imap_port = int(os.environ.get("IMAP_PORT", "993"))
    if not user or not pwd:
        return 0

    processed = 0
    try:
        since_date = (datetime.date.today() - datetime.timedelta(days=7)).strftime("%d-%b-%Y")
        with imaplib.IMAP4_SSL(imap_host, imap_port, timeout=20) as mail:
            mail.login(user, pwd)
            mail.select("INBOX")
            status, messages = mail.search(None, f'(UNSEEN SINCE {since_date} SUBJECT "Re:")')
            if status != "OK" or not messages or not messages[0]:
                return 0
            msg_ids = messages[0].split()[-5:]  # bounded: max 5 per cycle
            for mid in msg_ids:
                _, msg_data = mail.fetch(mid, "(RFC822)")
                if not msg_data or not isinstance(msg_data[0], tuple):
                    continue
                parsed = email.message_from_bytes(msg_data[0][1])
                from_raw = _decode_mime(parsed.get("From", ""))
                subject = _decode_mime(parsed.get("Subject", ""))
                from_name, from_addr = email.utils.parseaddr(from_raw)
                body = ""
                if parsed.is_multipart():
                    for part in parsed.walk():
                        if part.get_content_type() == "text/plain":
                            payload = part.get_payload(decode=True)
                            if payload:
                                body = payload.decode(part.get_content_charset() or "utf-8", errors="replace")
                                break
                else:
                    payload = parsed.get_payload(decode=True)
                    if payload:
                        body = payload.decode(parsed.get_content_charset() or "utf-8", errors="replace")

                if from_addr and body.strip():
                    resp = client.request("POST", "/replies", {
                        "from_email": from_addr,
                        "from_name": from_name,
                        "subject": subject,
                        "received_body": body.strip()[:2500],
                        "only_known_prospects": True,
                    })
                    if not resp.get("ignored"):
                        processed += 1
    except Exception as exc:
        print(f"  [imap] aviso: {exc}")
    return processed


def run_cycle(client: SellApiClient, dry_run: bool = False) -> None:
    now = datetime.datetime.now()
    print(f"\n[{now.strftime('%Y-%m-%d %H:%M:%S')}] Checking pipeline state...")

    # Step A: Check IMAP for incoming replies (free, bounded to 5)
    replies_found = 0 if dry_run else check_imap_replies(client)
    if replies_found:
        print(f"  handler   -> {replies_found} new reply(ies) classified and drafted for your OK")

    # Step B: Ask dashboard Worker for deterministic next decision
    hb = client.request("POST", "/engine/heartbeat", {})
    decision = hb.get("decision", "idle")
    items = hb.get("items", [])
    office = hb.get("office_hours", {"start": 8, "end": 19})

    print(f"  decision  -> {decision} (items={len(items)}, remaining_cap={hb.get('remaining_daily_cap')})")

    if decision == "paused":
        print("  paused    -> Kill-switch enabled in dashboard. Sleeping.")
        return

    if decision == "send_approved":
        in_office_hours = office["start"] <= now.hour < office["end"]
        if not in_office_hours:
            print(f"  quiet     -> Outside office hours ({office['start']}:00-{office['end']}:00). Deferring approved sends.")
            return
        max_per_cycle = min(len(items), 3)
        for item in items[:max_per_cycle]:
            if item.get("status") != "approved":
                continue  # double safety check
            if item.get("channel") and item.get("channel") != "email":
                continue  # social/WhatsApp DMs are sent via 1-click UI, never SMTP
            if dry_run:
                print(f"  [dry-run] -> Would send approved email to {item['to_email']} ({item['subject']})")
                continue
            try:
                send_approved_email_smtp(item)
                client.request("PATCH", f"/outbox/{item['id']}", {"action": "mark_sent"})
                print(f"  sender    -> Sent approved email to {item['to_email']}")
            except Exception as exc:
                print(f"  sender    -> Error sending to {item['to_email']}: {exc}")
        return

    if decision == "write_campaigns":
        max_drafts = int(os.environ.get("SELL_MAX_DRAFTS_PER_CYCLE", "3"))
        for p in items[:max_drafts]:
            if dry_run:
                print(f"  [dry-run] -> Would draft email for {p['org_name']}")
                continue
            res = client.request("POST", f"/prospects/{p['id']}/draft", {})
            provider = res.get("draft", {}).get("provider", "ai")
            print(f"  writer    -> Drafted for {p['org_name']} via {provider} (waiting for your OK)")
        return

    if decision == "profile":
        max_profiles = int(os.environ.get("SELL_MAX_PROFILES_PER_CYCLE", "3"))
        for p in items[:max_profiles]:
            if dry_run:
                print(f"  [dry-run] -> Would profile website {p.get('website')}")
                continue
            res = client.request("POST", f"/prospects/{p['id']}/profile", {})
            sigs = len(res.get("profile", {}).get("signals", []))
            print(f"  profiler  -> {p['org_name']}: {sigs} signal(s), email={res.get('email_status')}")
        return

    print("  idle      -> Nothing pending in queue. Add/discover prospects at https://yepzhi.com/sell")


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    load_dotenv(root / ".env")

    parser = argparse.ArgumentParser(description="Yepzhi Sell — 15-Minute Sellbird Heartbeat Engine")
    parser.add_argument("--once", action="store_true", help="Run a single cycle and exit")
    parser.add_argument("--dry-run", action="store_true", help="Inspect decisions without sending/writing")
    args = parser.parse_args()

    api_url = os.environ.get("SELL_API_URL", "https://yepzhi.com/sell/api")
    engine_token = os.environ.get("SELL_ENGINE_TOKEN", "").strip()
    if not engine_token:
        print("ERROR: Define SELL_ENGINE_TOKEN en .env para conectar con https://yepzhi.com/sell/api")
        return 1

    cycle_seconds = max(300, int(os.environ.get("SELL_CYCLE_SECONDS", "900")))
    max_cycles = max(1, int(os.environ.get("SELL_MAX_CYCLES_PER_RUN", "96")))

    client = SellApiClient(api_url, engine_token)
    print("=" * 60)
    print("Yepzhi Sell (Sellbird-compatible) is online.")
    print(f"Dashboard API : {api_url}")
    print(f"Cycle interval: {cycle_seconds}s ({cycle_seconds // 60} min) | Max cycles/run: {max_cycles}")
    print("Approval Gate : ON (nothing sends without your OK)")
    print("=" * 60)

    cycles = 0
    while cycles < max_cycles:
        cycles += 1
        try:
            run_cycle(client, dry_run=args.dry_run)
        except Exception as exc:
            print(f"  [error] Cycle {cycles} failed: {exc}")
        if args.once:
            break
        print(f"Cycle {cycles}/{max_cycles} complete. Sleeping for {cycle_seconds // 60} minutes...")
        try:
            time.sleep(cycle_seconds)
        except KeyboardInterrupt:
            print("\nEngine stopped by user.")
            break
    return 0


if __name__ == "__main__":
    sys.exit(main())
