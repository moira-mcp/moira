---
title: Telegram Setup
description: Configure Telegram workflow notifications, administrator registration messages and trusted lock PIN delivery
sidebar:
  order: 5
---

Workflows send ordinary notifications through `user-notification`. Moira also queues a message
when a step marked `humanGate` starts waiting for you or an agent opens a question with
`await-user`. A [question asked only in chat](/docs/integration/agent-guide/#waiting-for-the-user)
does not trigger a Moira notification. With `notify: "off"` the workflow handles the first
message for the marked step. With either setting, `remindAfter` schedules one reminder if
the step is still waiting.

When Telegram is enabled, both kinds of notification use your configured bot and chat ID.
The deprecated `telegram-notification` node sends only to Telegram. The `lock` node uses a
separate trusted delivery mechanism in Telegram for approval PINs.

Telegram requires text messages to fit its 4096-character payload limit. Workflow notification
formatting fits the selected Telegram delivery; other text channels receive their own full message
unless their provider requires fitting. Ordinary delivery has no shared per-user rate, concurrency
or work-deadline budget. Provider refusals remain failures, and an uncertain send is not
automatically repeated.

Telegram requests have no default response-header or body-idle work clock in Moira. Explicit call
deadlines and cancellation still apply. A lost connection or response does not establish whether
Telegram accepted the message.

## Setup

### 1. Create a Bot via @BotFather

1. Open Telegram and search for `@BotFather`
2. Send `/newbot`
3. Choose a display name (e.g., "My Moira Notifications")
4. Choose a username ending in `bot` (e.g., `my_moira_bot`)
5. BotFather will reply with a bot token — copy it (format: `123456789:ABCdefGHIjklMNOpqrsTUVwxyz`)

### 2. Get Your Chat ID

**Private chat**

1. Search for `@userinfobot` in Telegram
2. Send any message
3. Use the numeric user ID it returns as your private chat ID

**Group or supergroup**

Add the bot to the group and use the group's numeric chat ID, including the minus sign.
Everyone who can see the request there can read the PIN and approve the action. Choose a
private chat if only you should decide.

Do not put the bot token into a browser URL. URLs can be retained in browser history, screenshots, proxies, and logs.

### 3. Save Settings

1. Open Moira and go to **Settings → Notifications**
2. Find the **Telegram** card; **Telegram setup** in the section heading walks through these steps
3. Enter your **Bot token** in the corresponding field
4. Enter your **Chat ID** in the corresponding field
5. Make sure **Send notifications to Telegram** is turned on
6. Click **Save** for each setting

### 4. Send a Test Notification

When the Telegram card shows **Ready**, click **Send test**. Moira sends a fixed test message using
the saved settings; the browser does not resend the bot token or chat ID. You should receive the
message from your bot in Telegram.

:::caution[Important]
For a private chat, send at least one message to your bot before testing.
:::

## Administrator registration notifications

Each receiving administrator first configures their own Telegram card as described above. The
account must be admitted by the installation's access policy; a blocked or pending administrator,
or a disabled/incomplete Telegram channel, receives no registration message.

In **Admin → Settings Manager → Values → System configuration**, use **Notify administrators of
new registrations** and save. The global boolean `system.notify_admins_on_registration` is enabled
by default. Turning it off stops registration messages for the installation without changing
anyone's personal Telegram settings. The checkbox does not store another bot token or chat ID.

A successful new email or OAuth account triggers a plain Telegram message with its name, email,
registration time and a link to its administrator detail page. Existing-user sign-in, linking
another provider and failed registration do not trigger it. The ordinary **Send test** button
checks your saved Telegram delivery configuration; it does not simulate a registration.

Delivery does not hold up the registration response. A recipient's failure does not prevent
delivery to other administrators or invalidate the new account. Delivery is best-effort: a
timeout, lost response or process interruption can leave the outcome unknown, and Moira does not
automatically resend the event.

## Guided Setup via Agent

If you're using Moira through an MCP client (Claude Code, Claude Desktop), you can start the guided setup workflow:

```
execution({
  action: "prepare",
  workflowId: "moira/telegram-setup",
  parentExecutionId: "none",
  skipNotificationCheck: true
})
execution({ action: "execute", startAttemptId: "<Start attempt ID from prepare>" })
```

Set `skipNotificationCheck: true` when preparing this workflow if Telegram is not configured.
Otherwise `execute` returns a stable `START_PRECONDITION_CHANGED` receipt because of the
`telegram-notification` test node. The flag and its deprecated alias `skipTelegramCheck` skip
only the optional check for ordinary notifications. They do not disable or authorize sends
or bypass trusted PIN delivery for a `lock` node.

The workflow inspects masked existing settings, lets you test or explicitly replace them, keeps credentials out of workflow output, verifies persisted settings, sends a secret-free test, and confirms actual receipt.

## Workflow locks

A workflow containing a `lock` node starts only when the current user has a valid bot token and chat ID. Execute checks that configuration before creating the execution and stores a `START_PRECONDITION_CHANGED` receipt when it is unavailable. When execution reaches the node, Moira sends the generated PIN only to that configured chat and activates the lock after the send succeeds. A later send failure leaves no usable lock from that attempt; retry the same node after delivery is available.

Read the question before approving it. Moira accepts the signed **Approve** button only for
that active request in the configured chat. In a private chat only the recipient can approve.
In a group or supergroup, members can approve on the group's behalf. Pressing the same button
again cannot approve a later request.

When you save the bot token, Moira tries to register a webhook, the address where Telegram sends
button presses. The token can be saved even if registration fails. **Send test** checks
outgoing messages only. Without a signing secret, Moira sends just the question and PIN.

If the button is missing or does not work, check whether the request is still pending.
To approve it, give the agent the PIN from that exact message. Older unsigned buttons are
ignored. Use the original PIN to approve from an older message. The owner can also unlock
from the run page. MCP and workflow responses
do not reveal it. Save the bot token again to retry registration only with the owner's permission.
Replacing the signing secret invalidates earlier buttons.

## Troubleshooting

### "Chat not found" Error

For a private chat, open the bot and send it a message. For a group, check that the bot is
a member and the saved ID belongs to that group.

### "Invalid token" Error

The bot token is incorrect or expired. Go to @BotFather, send `/mybots`, select your bot, and check the token. Generate a new one if needed.

### "Network error" or "Timeout"

Check whether the original send was accepted and inspect its retained outcome before retrying. A lost response can mean delivery already happened; do not automatically resend an uncertain message. After a confirmed refusal, repair connectivity or settings. A deliberate new test is a new send. If connectivity remains unavailable, check whether the Moira server can reach `api.telegram.org`.

### Bot Does Not Respond

Bots created via @BotFather do not respond to messages by default. Moira sends through them when a
workflow triggers `user-notification` with Telegram enabled, a run starts waiting for you (or its
reminder is due), executes a deprecated `telegram-notification` node, or needs trusted PIN delivery
for a `lock` node.

### Notification Not Received

1. Check that you messaged the bot privately or added it to the chosen group.
2. Verify the saved chat ID. Use @userinfobot only for your private chat ID.
3. Verify the Telegram card is enabled and shows **Ready** under Settings > Notifications
4. Check the bot token has not been revoked
