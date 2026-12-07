# App push notification integration

All device endpoints require the normal user JWT:

```http
Authorization: Bearer <access_token>
Content-Type: application/json
```

## Register or refresh a device

Call this after login and whenever Firebase refreshes the app's registration token.

```http
POST /push/devices

{
  "token": "<firebase-registration-token>",
  "platform": "android",
  "deviceId": "<stable-app-installation-id>",
  "deviceName": "Pixel 9",
  "appVersion": "1.0.0"
}
```

`platform` can be `android`, `ios`, `web`, or `unknown`. Registering a refreshed
token for the same `deviceId` automatically deactivates the older token.

## Remove a device

Call this before logout:

```http
DELETE /push/devices

{
  "token": "<firebase-registration-token>"
}
```

The app may send `deviceId` instead of `token`. To sign out every device:

```http
DELETE /push/devices/all
```

Registered device metadata is available from:

```http
GET /push/devices
```

The response contains only a token preview; the full registration token is
never returned by the API.

## VPS Firebase configuration

Configure these as production environment variables from a Firebase service
account, then restart the backend:

```dotenv
FIREBASE_PROJECT_ID=...
FIREBASE_CLIENT_EMAIL=...
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
```

Do not commit the service-account JSON or private key. Device registration
continues to work when credentials are absent, but FCM delivery stays disabled.

## What the backend sends (FCM)

The app must handle these in both the foreground handler and the background
handler (app closed or in the background).

### Incoming call — data-only, high priority, TTL 45 s

No `notification` block, so Android does not show anything by itself. The app
must show its own full-screen ringing UI (CallStyle notification with a
full-screen intent, or a CallKit-style plugin).

```json
{
  "type": "incoming_call",
  "callId": "…",
  "callerId": "…",
  "callerName": "Riya",
  "callerPhoto": "https://… or empty",
  "callType": "video | audio",
  "mode": "direct | match",
  "ringSeconds": "45",
  "expiresAt": "2026-12-08T10:00:45.000Z",
  "title": "Riya is calling",
  "body": "Incoming video call on Reelaxy"
}
```

Answer: open the app, connect the socket with the user's token. The server
re-sends `incomingVideoCall` for this `callId` on connect (the app can also
call `GET /video-calls/incoming`); then emit `acceptVideoCall` as usual. Decline: connect and emit `endVideoCall` with
`status: "rejected"`. Ignore the push if `expiresAt` has passed.

### Stop ringing — data-only

```json
{ "type": "call_ended", "callId": "…", "reason": "answered | rejected | missed | ended" }
```

Dismiss the ringing UI for that `callId`. Sent when the call is answered or
declined on another device, the caller hangs up, or nobody answers.

### Missed call — normal notification

`notification` title "Missed video call", body "Riya tried to call you".
Android channel: `missed_calls`. Data:
`{ "type": "missed_call", "callId", "callerId", "callerName", "callType" }`.

### Chat message — data-only, high priority, TTL 7 days

Exactly one FCM push per message, with no `notification` block: the app builds
the notification itself (per-chat stack of recent messages, Reply action).
Call logs and chat-theme changes are not pushed. Skipped when the receiver
turned off message notifications.

```json
{
  "type": "message",
  "conversationId": "…",
  "messageId": "…",
  "senderId": "…",
  "senderName": "Gopal",
  "preview": "sa",
  "title": "Gopal",
  "body": "sa"
}
```

`preview` is the text, or a label for media ("📷 Photo", "🎤 Voice message",
"🎥 Video", "🎁 Sent you a gift", "GIF"). On tap, open that conversation.

Reply action (no socket needed):

```http
POST /messages/<conversationId>
Authorization: Bearer <access_token>

{ "receiverId": "<senderId from the push>", "content": "reply text" }
```

Create the Android channels `calls` (high importance, ringtone), `missed_calls`
and `messages` at app start.
