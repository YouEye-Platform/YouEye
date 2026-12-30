# App notifications

An app sends its messages into YouEye's own list of notifications (the bell). A message about one person reaches only
that person, household news reaches everyone who may open the app, and an admin tool's problems reach the admins.
Nothing is sent to an outside service. YouEye 0.14.0 and later.

There are three ways, and an app may use more than one:

| The app… | What happens |
|---|---|
| can send to an ntfy server, a Gotify server, a webhook or Apprise | It gets an address on the box that answers as that server does ([Addresses](#addresses)). |
| sends one message for everybody, without saying who may see it (Jellyfin) | YouEye asks the app, with each person's own key, who may see the item, and tells only them ([Items](#items-who-may-see-it)). |
| keeps each person's notifications but cannot send them (Nextcloud, Forgejo) | YouEye reads each person's own list with their own key ([Inboxes](#inboxes-an-app-that-cannot-send)). |

A native app that acts for the signed-in person uses `POST /api/v1/notifications` instead, with that person's
permission ([native-apps.md](native-apps.md#notifications-and-permissions)).

Code: `ui/src/lib/notify/` and `ui/src/app/api/apps/v1/notify/` (receiving), `control-panel/src/lib/market/`
(`managed-notify.ts` on and off, `notify-people.ts` each person, `notify-fetch.ts` items and inboxes,
`notify-keeper.ts` the minute pass), `shared/app-notify.ts` (what the Control Panel tells the dashboard).

## On and off

**Settings → Apps → the app → Connections → Notifications**, for admins:

- **Notifications from the app**, on or off. Off, the app's messages are refused from that moment and its address is
  taken out of the app. Turning them on again makes a new address.
- **Messages that name no one**: everyone who can open the app, or admins only.
- **Send a test**: a message to the admin's own notifications, sent as the app would send it.
- **Addresses**: for an app that is wired by hand, below.

| App | At first |
|---|---|
| installed new, and its manifest says `notify:` | on (the install dialog says so) |
| updated to a version that says `notify:` | off, until an admin turns it on |
| its kept data came back at an install | as it was; off when it had never been on |
| its manifest says nothing | off; an admin can turn it on and enter the address by hand |

An app without `notify:` starts with "admins only" for messages that name no one, for an app wired by hand is most
often an admin's tool.

Each person turns an app's notifications off for themselves in their own list, as for every app. That holds for every
message of this page. YouEye's own notices are not part of it.

## Who gets a message

Only people who may open the app now, always ([app-admission.md](app-admission.md)). Then, in this order:

1. The address belongs to **one person** (their own token): that person, whatever the message says.
2. The message **names a person**: that person. A name is tried as a user name, then as an email address; `to_id` is
   tried as the app's own id of the person. A name that nobody has, that two people have, or that belongs to somebody
   who may not open the app: the admins. Never everyone, for the message was meant for one person.
3. The message names **nobody**: the app's setting, everyone or admins. `audience=admins` in the address narrows it to
   the admins; nothing in an address or a message can widen it.

The answer to the app never says who got the message or whether anybody did.

## Addresses

They work **only from an app's own network** on the box (the doorway at the network's gateway, port 3001). Another
device, or a browser at the box's address, gets 404. Each carries a token that is good for this and nothing else. The
token says which app a message is from, so it belongs in that app and nowhere else.

| The app has a field for | Address | Token | Who it is for |
|---|---|---|---|
| an ntfy server | `http://<gateway>:3001/api/apps/v1/notify/ntfy` | as the access token, or as the password of any user name | the topic: a user name, or `youeye` for no one |
| a Gotify server | `…/notify/gotify` | as the application token | `?to=` or a `to` field in the body |
| a webhook | `…/notify/webhook/<token>` | in the address | `?to=<user name>` at the end of the address, or a `to` field in the body |
| an Apprise URL | `json://<gateway>:3001/api/apps/v1/notify/webhook/<token>` | in the address | `?to=<user name>` on a webhook address |
| an Apprise API server | `…/notify/apprise/<token>` | in the address | the addresses in the message's `urls` ([below](#apprise-messages-with-addresses)) |

**When an app offers several, take ntfy or Gotify before its webhook.** A webhook whose body the app decides itself may
hold no text to show (Sonarr's and Radarr's do not), and is answered with 400. One whose body can be written by hand
(Seerr, Paperless-ngx) works.

The ntfy address has a path (`/api/…/ntfy`). An app that keeps it works; Apprise's own `ntfy://` drops it, so an app
that sends through the Apprise library takes the `json://` address.

### What a message may hold

| | ntfy | Gotify | webhook, Apprise |
|---|---|---|---|
| title | `Title` header, `?title=`, `title` | `title` | `title`, `subject`, `?title=` |
| text | the body, `message` | `message` | `message`, `body`, `text`, `content`, or the body as it is |
| link | `Click` header, `click` | `extras["client::notification"].click.url` | `link`, `url`, `click`, `?link=` |
| urgent | priority 4 or 5 | priority 8 and up | `type`: `info`, `success`, `warning`, `error` |

These work with all of them, in the address (first) or the body:

| Name | Meaning |
|---|---|
| `to` | the person, by user name or email address |
| `to_id` | the person, by the app's own id (needs `account`, below) |
| `audience=admins` | admins only; in the address only |
| `item` | the app's item the message is about ([Items](#items-who-may-see-it)) |
| `group` | messages of one group become one (the episodes of a season) |

A body is JSON, a form or plain text. The text is shown as plain text: tags are taken out, and so are characters that
hide or turn text around. A title is cut at 200 characters, a text at 2,000. **A link is kept only when it leads to
the app's own address**; any other link is dropped. When an app writes the link as the last line of the text, that
line becomes the link. A person's list keeps an app's newest 1,000 messages.

### Answers

The app gets the answer the real server would give. A refusal has that server's shape too:

| Status | Meaning |
|---|---|
| 400 | the message could not be read, or has no text |
| 401 | the token is not valid; a person's own address answers this too while the app's notifications are off |
| 403 | an admin turned the app's notifications off, or the address belongs to a person who may no longer open the app |
| 404 | not an address of this page, or the request came through the box's own address |
| 413 | over 64 KiB |
| 424 | Apprise: an address in the message is not one of this app's |
| 429 | over 60 messages a minute from the app; `Retry-After` says when |
| 503 | YouEye is still starting; `Retry-After: 20` |

### Apprise messages with addresses

An app that uses an Apprise API server hands over the addresses with each message (`urls`). YouEye takes those that
are webhook addresses of this same app: each says who gets the message (the person whose address it is, or its
`?to=`). **Nothing is ever sent on to another service.** With one foreign address among them, the people of YouEye get
the message and the app gets 424; with none of its own, nobody gets it.

## Wiring an app by hand

For an app without `notify:`, or one more sender inside an app:

1. Settings → Apps → the app → Connections → Notifications: turn them on.
2. Copy the address of the kind the app supports, and the token when it has a field for it.
3. Enter it in the app's own notification settings.
4. To reach the person a message is about, put their name where the app can fill it in. Paperless-ngx's workflow, say:
   a webhook to the address with the parameter `to` = `{{owner_username}}`. Without a name the message goes to the
   people chosen under "Messages that name no one".

**An address of one's own.** Many apps have notification settings for each person. There, each person makes their own
address: Settings → Apps → the app → Notifications → **Make my address**. What is sent to it reaches only them,
whatever the message says. A new one stops the old one.

## In a manifest: `notify:`

```yaml
requires: { youeye: ">=0.14.0" }
notify:
  audience: everyone          # who gets a message that names no person: everyone (default) | admins
  env:                        # optional: added to the main container's environment
    NTFY_URL: ${notify.ntfy_url}
    NTFY_TOKEN: ${notify.token}
```

`${notify.*}` ([app-environment.md](app-environment.md)) works in `env`, `command`, a sidecar's `env`,
`files[].template` and the two setup files below. While notifications are off every one of them is **empty**, so an
app must treat an empty address as "no notifications". Turning them on or off writes what uses them again and restarts
the app; an app that uses none of them there is not restarted.

**`setup/notify.yaml` (`for: notify`)**: an app that takes its notification settings through its own API. It runs at
the install, when an admin turns notifications on, and when a restore gave the app a new address. `remove:` runs when
they are turned off, while the old address is still known. A step that fails leaves notifications on; it is tried
again, less often each time, and the settings page shows the last failure. Make every step safe to repeat, and never
overwrite a sender the household made itself: find YouEye's own by its name.

```yaml
schema: youeye.setup.v1
for: notify
steps:
  - http:
      method: POST
      path: /api/v1/settings/notifications/webhook
      headers: { X-Api-Key: "${secret.api_key}" }
      body: { enabled: true, options: { webhookUrl: "${notify.webhook_url}" } }
remove:
  - http:
      method: POST
      path: /api/v1/settings/notifications/webhook
      headers: { X-Api-Key: "${secret.api_key}" }
      body: { enabled: false, options: { webhookUrl: "" } }
```

**An app updated to a version that gains `notify:` stays off**, and its setup file runs when an admin turns it on. Where
an admin had turned it on by hand, it stays on with the audience it had, and the setup file runs after the update.

### Set up for each person

An app where each person sets their own notifications has **`setup/notify-user.yaml` (`for: notify-user`)**. It needs
`setup/api-user.yaml` ([app-manifest.md](app-manifest.md#app-keys)), because it runs with the person's own key:

```yaml
schema: youeye.setup.v1
for: notify-user
steps:
  - http:
      method: PATCH
      path: /api/users/me/preferences
      headers: { x-api-key: "${vault.key}" }
      body: { appriseNotifications: { enabled: true, urls: ["${notify.webhook_url}"] } }
```

Here `${notify.*}` is the **person's own** address: what the app sends there reaches only them. While the app's
notifications are on, everyone who may open the app and has signed in to it is set up by itself: once, and again only
when their key or the address changed. A failure waits from two minutes up to six hours before the next try. `remove:`
runs for each person when the notifications are turned off. The file also gets `${person.*}` and `${vault.*}`.

### `account`: the app's own ids

```yaml
notify:
  account: user_id            # a value setup/api-user.yaml keeps: keep: { into: vault, name: user_id, value: … }
```

For an app whose messages name people by an id of its own: `?to_id=` or a `to_id` field finds the person that way. It
knows only people who have a key for the app. Everyone who has signed in gets one while notifications are on, also
someone who removed theirs.

### Items: who may see it

```yaml
notify:
  items: { path: "/Items/{id}" }    # {id} once; any answer 2xx = this person may see it
```

The app sends `item` (and `group`) with its message. The dashboard holds the message, and within a minute YouEye asks
the app for that item **as each person**, with their own key:

- 2xx: this person may see it, and gets the message. 400, 401, 403 or 404: they may not.
- Any other answer: not known now. The message waits, up to 30 minutes for one person, so nobody is left out.
- A person without a key is not told, because YouEye cannot know whether they may see it.
- Messages of one `group` become one message, once none has come for two minutes (20 minutes at most): one episode
  keeps its own words, more are listed under the group's name. Each person's holds only what they may see.
- A message waits a day at most, and an app has at most 500 waiting.

A named person, a person's own address and the admins still go first: an `item` changes nothing in a message to them,
or while "Messages that name no one" is set to admins only. In an app without `items:` the field means nothing. The same
words about the same item are told once.

### Inboxes: an app that cannot send

```yaml
notify:
  inbox:
    path: /api/v1/notifications?all=false      # on the app, read with the person's own key
    headers: { Accept: application/json }      # optional
    list: ocs.data                             # where the list is; absent: the answer is the list
    id: id                                     # the entry's id
    changed: updated_at                        # optional: a field that changes when the entry is raised again
    when: { unread: true }                     # optional: only entries with these values (null too)
    title: "{repository.full_name}"            # text with {field} places
    message: "{subject.title}"
    link: "{subject.html_url}"
```

An app with several kinds of entries names the field and gives each kind its title; a kind that is not listed takes
`title`, and is left out when there is none:

```yaml
    kind: type
    titles: { mention: "{user.name} mentioned you", follow: "{user.name} follows you" }
```

Every two minutes YouEye reads the list of each person who has a key, and what is new goes to that person and nobody
else. What was there at the first look is not news, and neither is what came while the notifications were off. The
list is expected newest first. At most 20 new entries are taken at a look. Reading marks nothing as read in the app.
After a restore or a new install the lists are looked at anew, so an app may count its entries from 1 again: a new
entry is told even when an older one had the same id.

## A household notice from a native app

A native app that says `notify:` can also tell the household something that is not about the person who is using it.
Canvas has `notifyHousehold()` for it ("The shopping list is ready"), to everyone who may open the app, to one of them
(`to`), or to the admins. For a message to the person themself, `sendNotification()` stays the right one: it needs
their permission and can be drawn by the app.

## Routes

On the Control Panel (Settings uses them; changes need the CSRF token):

| Route | Who | What |
|---|---|---|
| `GET /api/market/app/<id>/notify` | admin | `enabled`, `audience`, `automatic` (the manifest says `notify:`), `pending` and `problem` (what is still to do in the app), `addresses` |
| `PUT /api/market/app/<id>/notify` | admin | `{ enabled?, audience? }` |
| `POST /api/market/app/<id>/notify/test` | admin | a test message to the person who asks |
| `GET`, `POST`, `DELETE /api/market/app/<id>/notify/me` | everyone who may open the app, about themselves | shows, makes (the old one stops working) or removes the person's own address |

## How it is kept

- `/var/lib/youeye/app-<id>/notify/` (folder 0700, files 0600): whether they are on, the app's token, each person's
  own token and what was seen of their inbox. Backups, restores and kept data carry it. A restored app keeps its
  token.
- The dashboard gets only the SHA-256 of each token (`/api/ui-bridge/app-notify`), with who it belongs to, and the
  people's user names and email addresses from YouEye ID.
- A token has 256 random bits and starts with `yena_` (an app's) or `yenp_` (a person's). It opens nothing but the
  addresses of this page: it is not the app's service credential
  ([app-service-credentials.md](app-service-credentials.md)). Setup output and the diagnostics report take it out,
  also inside an address.
- A person removed for good loses their token in every app; one who is turned off, or can still be restored, keeps it. An app that is removed loses all of them.
- The keeper goes over all of it every minute, and in a moment after an app job or a change of people: what the
  dashboard misses, what could not be finished in a stopped app, and people who are new.
