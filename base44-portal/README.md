# Client portal — Base44 frontend ↔ VPS portal API

The agency's customers log into a **second, separate Base44 app**. This directory is the source of
truth for the code that lives inside it; `base44/` next door does the same job for the internal app.

```
Customer's browser ──invoke──▶ base44/functions/portal ──Bearer──▶ VPS /api/v1/invoke
   (DotAnalytics SPA)           (Deno, holds PORTAL_API_TOKEN)      (portal* ops only)
```

## Two apps, two tokens, one API

|                | internal                              | client portal                             |
| -------------- | ------------------------------------- | ----------------------------------------- |
| Base44 app     | `6a9fc1bd1da17a04aaf31ecc` (MetaMuse) | `6a91757327c7555d5f5a8f91` (DotAnalytics) |
| slug           | `analytic-meta-muse-view`             | `wakeful-data-pulse-view`                 |
| function       | `vps`, `vps-stream`                   | `portal`, `portal-stream`                 |
| secret         | `VPS_API_TOKEN`                       | `PORTAL_API_TOKEN`                        |
| ops reachable  | all of them                           | **only `portal*`**                        |
| identity table | `users` (staff)                       | `portal_users` (customers)                |

`src/server/api/http.ts` picks the audience from **which secret arrives**, not from a role on the
caller. That is the entire boundary, and it is why the portal app is safe to publish: it cannot
address `getFinance`, `listUsers` or `resetAndResync` — those ops are unaddressable with its token,
not merely forbidden. The two tokens must differ; the transport refuses to start a request if they
are equal, because the staff comparison runs first and would silently promote every customer.

## Why the portal does not reuse `users` / `approved`

The staff path calls `provisionFederatedUser()`, which **creates** a `users` row for any email the
proxy asserts, `pending`. That is right for a colleague's first sign-in. It is wrong for a
customer-facing app: it would fill the internal Users page with customers, and `approved` is a
single binary flag that unlocks all ~100 ops — including the 28 that carry no authorisation check of
their own, because the cookie gate was always in front of them. Approving a customer there would
hand them the agency's own numbers.

So portal identity is its own table, nothing is auto-created, and an unknown email is refused.
Authorisation is `portal_grants` → `brands` → `brand_accounts` → `ownedCampaignIds()`, resolved in
`src/portal/scope.ts` into an explicit campaign **whitelist**. An empty scope returns no rows.

## Vocabulary: the console's words are not the schema's

| admin console says | schema / code                                                | what it is                                    |
| ------------------ | ------------------------------------------------------------ | --------------------------------------------- |
| **Owner**          | `clients` row                                                | the agency's customer on the Notion board     |
| **Client**         | `brands` row                                                 | one portal: what a login is granted, as a set |
| **Brand**          | a group of an owner's Notion board rows (`projectGroups`)    | one brand, across all its engagements         |
| **Engagement**     | one board row ("project") in `clients.raw`, keyed by page id | one month/campaign run, with its ad accounts  |

Board rows group into Brands by title automatically: the first word, without a URL scheme or domain
ending (`autoGroupKey` in `src/portal/brand-accounts.ts`) — so `betonline.ag (August/September)`
and `betonline.ag (June 2026)` are Brand "betonline.ag", and `Watt2Trade Renewal May 2026` joins
`watt2trade.com`. On the Client page an admin can rename a Brand, move a row into another Brand or a
new one, or send it back to automatic (`portal_project_settings.group_key`). A Brand's own name and
ad page live in `portal_group_settings`, and its commission schedule in `commission_defaults`
(`target_id` = `<owner>:<group key>`), both keyed by owner + group key, so next month's row joins
the Brand and gets its settings with nothing re-set.

Grant scopes keep the code names: `brand` = a whole Client, `group` = one Brand held **through** a
Client (`target_id` = `<owner>:<group key>`, `parent_id` = the `brands` id), `campaign` = one
campaign.

A campaign counts under exactly one board row of a Client: the **newest** row (board order is
newest first) whose accounts include its account — boards reuse one account for each month's
engagement (`projectOfAccount`). Its Brand is that row's group; that Brand's settings apply, and a
Brand grant opens it. A Brand whose rows share an account with a newer row of ANOTHER Brand shows a
"shared with a newer brand" marker, because its settings do not reach those campaigns.

The customer portal uses the same meaning: its "All brands" picker, the `brandIds` filter on
every `portal*` op, a campaign row's `brandId` and the report's per-brand totals are all Brands
(groups, by `<owner>:<group key>` — `portalBrandOf` in `src/portal/scope.ts`). A campaign on an
account no covered row lists falls back to its Client, so the Brands always add up to the whole.

`portalBootstrap` lists both levels, and the portal words them the customer's way — a Client is
their "client", a Brand their "brand":

```ts
{
  user: { name: string | null; email: string },
  freshness: { syncedAt: string | null; completeThrough: string | null },
  clients: { id: string /* brands.id */; name: string }[], // by name; only those a brand is under
  brands: { id: string; name: string; clientId: string /* one of clients[].id */ }[], // by name
}
```

A Brand is listed under the Client it is reached through; one reached through two of the
customer's Clients appears once, under the first by name (`portalBrands`). The fallback entry has
`id === clientId` and is shown as that client's "Other campaigns", not as a brand named after the
client. Only ids and names cross: no commission, ad account or owner id.

The portal opens on every brand combined, and says so: the brand picker shows a layered icon and
a count, a strip under the top bar reads "Combined results for N brands across M clients" with
one-click picks, and the overview headline names the scope. The picker groups brands under their
clients when there are several (a client header selects that whole client; each brand has an
"Only" action). A single-brand customer sees neither picker nor strip. Opening a campaign shows
that campaign's own figures without changing the portal-wide selection.

## What a customer must never receive

Enforced in `src/portal/markup.ts` and `src/portal/scope.ts`, not by reviewer discipline:

- **Raw spend.** Commission is folded into `spend` on each daily campaign row _before_ aggregation,
  so every derived cost metric is consistent and there is no list of "cost keys" to forget.
- **The commission rate itself.** It exists server-side only.
- **A campaign name that names somebody else.** The client-facing name defaults to `campaigns.name`,
  which is fine for most of them. `src/portal/name-review.ts` flags the tail that is not — a
  " - Copy" suffix (99 of 628), an opaque id (38), Meta's placeholder text (13), an embedded URL
  (2, one a competitor's tracking domain), or a name mentioning a DIFFERENT client. None currently
  do: the ones that look like it sit on shared accounts and are attributed to the client they name,
  through the ownership ladder rather than through their ad account. `portal_campaigns.alias`
  overrides the name; `hidden` is the only way to withhold a campaign.
- **Another client's anything.** Shared and recycled ad accounts make account-based attribution
  wrong, so ownership always resolves through `ownedCampaignIds()`.

`src/server/api/portal-surface.test.ts` asserts the set of `portal*` ops is **exactly** an expected
list. Widening the customer-reachable surface therefore has to be a reviewed line in a diff. Staff
ops that administer the portal must NOT be named `portal*` — that prefix is the allowlist.

## Onboarding a client — the required sequence

**The portal shows a client nothing until someone does this**, and every gate fails closed, so a
half-finished setup shows them nothing rather than something wrong. All of it happens in the
customer app's own admin console at `/admin`, signed in as a Base44 user whose role is `admin`.
Each client's page opens on a **Setup** checklist (ad accounts found, campaigns ran in the last 30
days, names checked, someone can see it, someone has signed in) with the fix beside each open step,
and Home's _Client setup_ lists every client still missing one. _Needs attention_ flags the rest.

In practice it is two steps: add a client, and add a person to it. Everything in between has a
working default.

1. **Add the client.** `/admin/brands` → _Add client_ (or _Add new client…_ in the Add person
   form). Search for the owner; an owner that already has a client is marked _Already a client_ in
   the list and, once picked, gets a loud warning with a button to open (or use) that client — a
   second client for the same owner needs its own tick. Its Notion brands appear
   **already selected**, and the ad accounts follow from them — there is nothing to map by hand.
   Leaving every brand selected stores "follow this owner", so a row added to the board next month
   is included by itself. Nothing is typed in: the name is the owner's, and a new client with no
   commission entry bills at `PORTAL_DEFAULT_COMMISSION` (10%). There is no website or monthly
   budget any more (the columns are retired, and the portal's pacing stat with them).
   Then, on the client's page, set its **Client defaults** — commission (_Change…_, see step 3) and
   **Ad page** (the page name and profile photo every creative preview shows as the advertiser,
   whichever Facebook page each ad really ran under; blank falls back to the client name and
   initials; the photo is uploaded to Base44's public storage and must be https). Each **Brand**
   below can override the ad page field by field (`portal_group_settings`) and has its own
   commission schedule; anything it leaves unset inherits the client's value. Check the grouping
   there too — rename a Brand, or move a row the title rule put in the wrong one.
2. **Check the campaign names.** On the client's page, under _Campaigns_. Names default to Meta's
   own, so a client can already see everything — you do not have to name anything for the portal
   to work. The list puts the flagged handful first, each with its flags: a " - Copy" suffix, an
   opaque id, Meta's placeholder text, or — the one that matters — a name mentioning another
   client. _Edit_ renames one or sets `hidden` on anything the client should not see at all. (The
   console's cross-client Campaigns page is gone; the setup checklist's _Review names_ scrolls to
   this list.)
3. **Set commission, if it differs.** Two levels the console edits, each a dated schedule: the
   Brand's (the Brand row on the client's page → _Change…_) and the Client default (_Client
   defaults_ → _Change…_), stored server-side in `commission_defaults`. The server also bills a
   per-campaign level (`campaign_commissions`, checked before the Brand's) that the console no
   longer edits; it held no entries when its editor was removed. An entry applies **from its
   date, inclusive,
   until the next entry at the same level**; a day with no entry at a level falls to the level
   below as it stood **on that day** — campaign, then Brand, then Client, then 10%. So a change is
   made by adding an entry from the day it takes effect: "14% from 1 October" leaves September at
   whatever it billed and prices October onwards at 14%; "11% from 1 November" then lowers it from
   that day. Rates may go up or down (0–100%), any number of times, dated from 2020-01-01 up to a
   year ahead. A Brand or Client entry can also be _Inherit_, handing its days back to the level
   below from that date. Days before a campaign's first entry are never priced at that entry —
   they keep inheriting. Periods cannot overlap: each ends the day before the next begins. Editing
   or deleting an entry that has already started, or adding one dated in the past, re-prices those
   past days in the portal and in any report re-run for them — the dialog asks before it does. The
   dialog's timeline is resolved by the server (`effectiveTimeline`), the same rule `markupRows`
   bills by, and no rate ever reaches a portal response.
4. **Add a person.** The client page's _Add person_ (client already chosen), or `/admin/users` →
   _Add person_ (pick the client). Choose everything for the client — one whole-client grant, which
   also covers brands it gains later — or only some of its brands. `invitePortalUser` creates the
   `portal_users` row **already `approved`** together with those grants in one transaction (an
   invite is the admin's decision, so there is no separate approval step), then the console emails
   them our own invitation ("You're invited to DOT Analytics") through the **`invite-email`
   backend function**, with a button to `/register?email=…` — the **set-up page**, where they
   choose a password (or use Google) and confirm the 6-digit code Base44 emails them. It has to be
   a function: Base44 refuses `Core.SendEmail` from the browser ("blocked from direct app-runtime
   calls") for every caller, admins included, so the console's earlier direct calls always failed
   silently into the fallback. The function requires the Base44 `admin` role, sends with the
   service role, and is templated — the console sends only `{kind: "invite" | "setup", email,
name, password?}`, never a subject, body or link — so a compromised admin page can send nothing
   but these two emails, linking only to `https://analytics.dotaudiences.com`. It reaches an
   address that has never signed up because the app is on a paid plan with its own verified domain.
   Base44's own invitation (`users.inviteUser`) is the fallback when ours cannot be sent, and the
   console shows why ours failed: its only link is the site's home page, with no way to set a
   password, so it works only through the login page's _First time here? Set up your account_. The
   set-up page answers an address that already has an account with the ways in (log in, reset the
   password, or activate an account the admin created), so one email serves everyone. Typing an
   address that already has a login gives that login the access instead (and activates a
   not-activated one; a paused one stays paused until resumed); nobody is invited twice. The email
   **must match their Base44 login address exactly**; an unknown address is refused rather than
   created.

   _Advanced_ in the same form creates the account with a password the admin types: `auth.register`
   creates it and Base44 emails a bare 6-digit code — no link, no explanation — that must be entered
   once before the first sign-in. So the console also sends a setup email ("Activate your DOT
   Analytics account") with a link to `/activate?email=…` and the steps, optionally including the
   password. The activation page takes email, code and password on one screen, can email a fresh
   code, and signs them in. If an email fails, the form offers the link it would have carried to
   copy instead. Base44 has no way to set an already-verified password.

5. **Adjust access later.** A row's _Manage access_ on Users lists every Client, its Brands
   and their campaigns: a whole Client (every campaign it owns, now and in future), one Brand, or
   single campaigns. A grant pointing at a campaign the Client's owner no longer owns is ignored,
   and so is a Brand grant whose Client no longer covers any of its rows, so a recycled ad account
   cannot hand a login somebody else's history.

The client then signs in at the portal URL with that address. The app is public with its own
login pages (`public_without_login`), so anyone can create an account on the set-up page — an
account nobody added sees "you're signed in — no data linked yet", because access is the
`portal_users` row, not the account.

Users lists **everyone with a sign-in**, not only portal logins: the portal logins
(`listPortalUsers`) merged by address with the app's accounts (the `app-users` function, below).
A login shows as **Active** (has signed in), **Invited** (has not yet — the row's send button
resends the invitation the same way), **Paused** (`rejected`: signs in to nothing until resumed)
or **Not activated** (`pending`, only logins invited before invites created them approved). An
account with no login is **Pending** — they signed up on their own and see nothing — or, for an
admin, **Admin only**. Pending people are also on Home ("N people waiting for access"). _Give
access_ opens Add person with their address: it creates the login with the chosen access and
emails them "Your DOT Analytics access is ready" (`invite-email`, kind `access`) instead of an
invitation, since they already have an account. Opening a login's row runs an **access check** in
the portal's own order — login on, access held, a visible campaign reached, one that ran in the
last 30 days (the range the portal opens on), signed in — with the fix next to the first failure
and a _Preview as them_ button; a row whose check finds nothing to show carries a warning.

**Roles.** Every account is a **Super admin**, an **Admin** or a **Member**, shown in the Role
column; nobody can change their own. The Role menu gives **Admin** or **Member** only, with a
confirmation: super admins are made in MetaConsole, never here (`app-users` refuses `superadmin`).

| role        | Base44 role | VPS `users` row        | can                                                      |
| ----------- | ----------- | ---------------------- | -------------------------------------------------------- |
| Member      | `user`      | none, or `member`      | the portal: only the clients, brands and campaigns given |
| Admin       | `admin`     | `admin`, approved      | this console, except anything a super admin restricted   |
| Super admin | `admin`     | `superadmin`, approved | everything, including restricting                        |

The console takes both halves: the Base44 `admin` role (`staff` checks it) and an approved admin
or superadmin row on the VPS (`requireAdmin`). The `app-users` function keeps them together — it
calls `setConsoleRole` as the acting admin first (the rules from `roleChangeError`: a super admin
is unmade only by a super admin; a `console.role` audit entry; making an admin provisions and
approves the row), then sets the Base44 role. The VPS row is also MetaConsole's, so the role here
is the role there. An Admin whose VPS row is missing or unapproved (made admin in the Base44
dashboard directly) carries a warning and a one-click _Approve_.

**Super admins are invisible to admins.** For a caller who is not a super admin, `app-users` `list`
leaves out accounts whose VPS row is `superadmin`, and `listPortalUsers` leaves out portal logins
with a superadmin's address (`withoutSuperadminLogins`), so they appear nowhere in the console —
Users, Home, search, _View as_, a client's viewers. Super admins see each other. `listUsers` itself
is unchanged: `app-users` needs every row to know who to leave out, and MetaConsole reads it too.

**Restricting.** A super admin can restrict a whole client, one brand, or single campaigns
(_Restrict_ on the client page, its brand rows and its campaign rows; `setRestriction`, table
`console_restrictions`). For every admin who is not a super admin:

- The console never shows it: `listBrands`, `listCampaigns`, `listCampaignPresentation`,
  `listAccounts`, `listClientProjects` and the grants in `listPortalUsers` leave it out on the VPS
  (`src/server/fns/console-restrictions.ts`), and a write touching it is refused. A login holding
  restricted access shows "+N restricted" and can't be paused or deleted by them.
- Their own portal login, and any "View as client" they open, leaves it out too
  (`src/portal/restrictions.ts`, applied inside `portalScope`): a staff row that is not a
  superadmin, or a Base44 admin with no staff row, is restricted.
- They reach only the console's own ops (`ANALYTICS_CONSOLE_OPS` in `src/server/api/http.ts`):
  the staff token behind this console is MetaConsole's too, and MetaConsole's own reads would show a
  restricted client in full.

The client's own members keep whatever they were given, and super admins see everything. All of
this applies only to requests the DOT Analytics functions mark `X-Surface: analytics` (`staff`,
`staff-stream`, `app-users`); **MetaConsole is unaffected** — an admin there still sees every
client. A campaign on an account two clients share stays visible through the unrestricted client.

`app-users` (`base44-portal/functions/app-users/entry.ts`) is admin-only, reads accounts with the
service role, and asks the VPS (`listUsers` / `setConsoleRole`, `X-Actor-Email` = the caller)
before it reads or changes anything, so it refuses exactly whom `staff` refuses.

Steps 2 and 3 are optional — names and commission both have defaults that work. If the client's
Notion board has no ad accounts on it yet, the brand screen says so and data appears as soon as
the board is filled in.

A client's campaign list holds only the campaigns that DELIVERED in the window they are looking
at. Meta keeps every campaign ever created on an account, so a grant covering 34 campaigns
typically means 6 that ran and 28 abandoned drafts and duplicates; listing all of them is noise,
and Ads Manager hides no-delivery campaigns by default too. The rule is "no delivery", not "no
spend" — a campaign with any figure the portal also sums stays on the list, so the table's columns
always add up to the overview's totals. An unfiltered whole-range report follows the same rule;
asking a report about specific campaigns still returns their zeroes, because that is the answer.
Campaign detail pages stay reachable either way, so an old link never 403s.

To revoke: remove the grant (immediate), or pause the login (`rejected`), or delete it — deleting
cascades their grants. Deleting a client also deletes the grants pointing at it and the Brand
grants held through it, because `portal_grants.target_id` / `parent_id` deliberately carry no
foreign key.

## Viewing the portal as a client

`/admin` → _View as client_ in the header, or the eye button on a Users row, opens the real
portal as that login — the same brands, campaigns, client-facing names and marked-up figures —
with a banner and an Exit. A pending or rejected login previews as the screen that login gets.

- **It is a staff op, not a portal-transport field.** Every portal call is routed through
  `viewPortalAs` (`src/server/api/ops/portal-admin.ts`) on the `staff` function, so it needs the
  staff token, the Base44 `admin` role and `requireAdmin()` — the client token cannot address it.
  Letting the portal transport accept "act as this address" would make identity a request field
  on the one surface a customer can reach. AI Intelligence turns, which stream, take the same gates
  through `staff-stream` instead (see the next section).
- **It dispatches only `portal*` ops**, and runs them the way the portal transport does: same actor
  resolution, same approval floor, staff context explicitly empty. `src/server/api/view-as.test.ts`
  pins its op set to exactly the client-reachable one.
- **The client's `last_seen_at` is left alone**, because the admin console reports it as client
  activity. One `portal.view_as` audit entry is written per preview (on `portalBootstrap`).
- **The preview lives in the admin's browser tab** (`sessionStorage`). Entering and leaving reload
  the page, so no cached figure crosses between the admin's own view and the client's; opening
  the admin console or signing out ends it.

## AI Intelligence — the portal assistant

Customers can ask about their results in plain English: _AI Intelligence_ in the sidebar (`/ai`),
with a suggestions strip on the Overview. It runs the internal Ask assistant's loop
(`runAgentLoop`, `src/server/agent/chat.ts`) with an injected tool set, prompt and context of its
own (`src/server/agent/portal/`) — not the internal assistant with a filter on top, whose tools
read finance, infrastructure and every client's raw spend.

```
browser ──fetch──▶ base44/functions/portal-stream ──Bearer PORTAL──▶ POST /api/v1/portal/chat/stream
 { brandId, messages }   (X-Actor-Email from auth.me())               (NDJSON, see below)
```

**One brand per turn, enforced on the VPS.**

- The request names a brand; `bindPortalBrand` (`src/server/agent/portal/tools.ts`) looks it up in
  the caller's OWN `portalBrands(portalScope(actor))` and answers `403 brand_forbidden` otherwise —
  not through `narrowToPortalBrands`, which reads an unknown id as "all brands". The scope is then
  narrowed to exactly that brand and verified to hold nothing else.
- The tools close over that narrowed scope. None takes a brand or client parameter; a campaign id
  the model passes is re-checked (`portalBrandOf(scope, id) === brand`). They read through the same
  `build*` functions as the pages (`src/server/fns/portal.ts`, `portal-creative.ts`,
  `portal-report.ts`), so every figure is marked up exactly as on screen; the module imports no
  commission loader. Tools: `get_overview` (KPI strip), `get_daily_trend` (chart), `list_campaigns`,
  `get_campaign` (ad-set spend flagged as an estimate), `get_breakdown`, `list_creatives` (copy and
  metrics, no media or landing URLs), `get_report` (with its correct total), `get_data_freshness`.
  Windows: `days` ≤ 400 or `since`/`until` spanning ≤ 400 days.
- The prompt is customer-facing and names only that brand; the per-turn context is today's date and
  the brand name. It refuses other brands, clients, the agency, commission and margins, and says
  nothing about internal systems. All money is USD.
- The conversation lives in the customer's tab (`sessionStorage`, one thread per brand). The server
  keeps no thread and accepts text only — no tool results come back from the browser.

**Events** (one JSON object per line): `status`, `tool_start`, `tool_end`, `delta`,
`cards {title, kpis}`, `series {title, unit, points}`, `done {toolCalls}`, `error {message}`. The
internal union's `start` and `report` never reach a customer, and `done` carries no cost
(`toCustomerEvent` in `src/server/agent/portal/turn.ts`). Refusals before the stream starts are the
usual `{ ok: false, error: { code, message } }`: `400 bad_request`, `403 brand_forbidden`,
`429 daily_limit`, `429 too_many_in_flight`.

**Guards.** At most 20 messages per request, the question ≤ 2,000 characters, any message ≤ 8,000
and all of them together ≤ 40,000; 5 model round-trips and 12 tool calls per turn; effort `medium`
on the configured model (Settings → Assistant, same key as the internal assistant — none configured
means a polite error event); 2 turns running at once per login; 40 turns per login per UTC day. A
turn is reserved before it streams: under a per-login advisory lock, today's `portal_chat_turns`
rows are counted and the turn's row inserted (`error = 'in_progress'`), then filled in with the
question's answer, tool calls and cost when it ends (DDL in `src/db/schema.ts`), so simultaneous
requests cannot slip past the cap. The Overview's suggestions ask at once (router state); a
`/ai?q=` link only fills the composer.

**Previewing it as a client.** `staff-stream` (admin role checked in the function, like `staff`)
forwards to `POST /api/v1/viewPortalAs/chat/stream` on the staff token, which needs an approved
admin (`requireAdmin()`), writes a `portal.view_as.chat` audit entry per turn, and runs the same
turn as the previewed login — logged with `viewed_by`, not counted against their daily limit. The
JSON `viewPortalAs` op cannot carry a stream, hence the second function.

## Reports: templates and scheduled emails

The Reports page (`/reports`) builds a report with `portalReport` — every figure from
`buildRows` (`src/server/fns/portal-report.ts`), each source row's spend at its campaign's
commission for that day, before anything is summed, like every other portal number. Rows split by
brand, campaign, campaign group, audience (ad set), ad, age, gender, age & gender, country, region,
platform, placement, device or hour of day; columns are any of the metrics in
`src/portal/report-columns.ts`, which `portalReportCatalog` serves to the builder with labels,
groups and hints. A column a breakdown's rows cannot supply (the column's `notFor` lists those
breakdowns, e.g. reach by hour) comes back `null` and the report's `notes` say so; a ratio over
zero (cost per registration with no registrations) is `null` too, without a note. The total's
reach and other de-duplicated counts are always each campaign's largest day, summed, so they do not
change with the breakdown. Hours and age bands list in their own order. On top of the builder:

- **Campaign groups**: campaigns of one Brand whose client-facing names match (trimmed, case-blind)
  are one row. An admin files differently named campaigns together with a report group
  (`portal_campaigns.report_group`, the campaign's _Edit_ popover in the console).
- **Sections** (layout, daily or weekly reports): one block per row label with every period — zero
  rows on quiet days — and the block's own Total from the server (`portalReport` `sections: true`),
  then the overall total; on screen, in the PDF and in both downloads. A block of nothing but zeros
  is left out.
- **Downloads**: _Excel_ (`src/lib/reportXlsx.js` in the app) is formatted like the client's own
  sheet — navy section titles, light-blue headers, shaded totals, real dates and numbers with
  `$#,##0.00` / `#,##0` formats, frozen header. _CSV_ is plain numbers with "(USD)" headers, as it
  always was.
- **No conversions, no "results".** Meta's conversions and results mean a different event per
  client and per campaign, so reports name the event they count — purchases, registrations, leads
  — and the dashboard, the assistant and the picker never offer either. Retired column keys drop
  out of saved configurations (`knownColumnKeys`). The dashboard offers each event with its own
  cost — leads and cost per lead, registrations and cost per registration, purchases and cost per
  purchase — on the Overview cards and chart, the Campaigns table and the campaign page; campaign
  rows, the campaign detail and every series point carry `leads` beside `registrations` and
  `deposits` (`PortalEvents`).
- **Templates** are personal: _Save as template_ keeps the builder's whole configuration (brands,
  campaigns, range, columns, breakdown, granularity, layout) under a name unique per login, and the
  star in _Templates_ marks the one the page opens with (at most one). Stored as configurations
  only in `portal_report_templates`; brand and campaign ids are filters re-applied over the
  caller's scope on load, so a template never reaches anything its owner has since lost.
- **Schedules** (_Schedule email_) email the report daily, weekly (a weekday) or monthly (day
  1-28) at an hour on the creator's browser time zone. The period each email covers is not
  picked: it follows the cadence (`PERIOD_FOR_CADENCE`) — daily covers yesterday, weekly last week
  (Mon–Sun), monthly last month — always complete days. The email is small whatever the report
  holds: the report's totals in one column and a _Download Excel_ button. The file is the whole
  report, built on the VPS (`src/server/fns/portal-report-xlsx.ts`, a cell-for-cell port of the
  app's `src/lib/reportXlsx.js` — keep the two in step) and stored by the function in Base44's
  public storage (`UploadFile`): anyone holding the link can download it, which is what lets a
  recipient without a portal login open it. A report with no rows sends "No delivery in this
  period." and no file. Emails sent before this linked `/reports?r=<config>` (`&download=`), which
  the Reports page still opens.
- **Recipients** are addresses the owner types — nobody is suggested, and they need no portal
  login (`recipient_emails`, at most 25). The owner is checked at every send: an owner who has lost
  the report's brands sends nothing.
- **Send now** (the paper-plane on a schedule, then _Send now_) emails it at once to every
  recipient, covering the same period the next scheduled email would. It does not touch the day's
  claim, so the regular email still goes, and its outcome shows as the schedule's last run. Hidden
  while an admin previews a client: the email would go out in the client's name.

Ops (all `portal*`, the caller's own rows only): `portalReportTemplates`,
`portalSaveReportTemplate`, `portalDeleteReportTemplate`, `portalReportSchedules`,
`portalSaveReportSchedule`, `portalDeleteReportSchedule`. Refusals a person can act on ("you
already have a template called …") come back as `{ error }` in `data`. An admin previewing a client
can use them too; each write is audited as `portal.view_as.write`.

**Who sends the email.** The VPS has no mail and Base44 cannot read the figures, so:

```
workflow "Send scheduled reports" (cron 2 * * * *, UTC)
  └─▶ function report-schedules ──VPS_API_TOKEN──▶ POST /api/v1/report-schedules/claim
        │                                            claims due schedules (last_run_date, one
        │                                            conditional UPDATE), builds each report and
        │                                            its .xlsx, returns finished emails
        ├─ Core.UploadFile (the .xlsx), its URL into the email, then
        ├─ Core.SendEmail (service role), one per recipient
        └──────────────────────────────VPS_API_TOKEN──▶ POST /api/v1/report-schedules/settle

Reports page, Send now
  └─▶ function report-schedules {action:"sendNow", scheduleId}
        ├──VPS_API_TOKEN──▶ POST /api/v1/report-schedules/send-now {scheduleId, email: signed-in}
        │                     one schedule's email, only for its owner's address; no claim
        └─ UploadFile, SendEmail, settle — as above
```

Delivery is at most once: the day is claimed before the report is built, so overlapping or
repeated runs cannot send twice, and a failure is recorded on the schedule (shown under it on the
Reports page) rather than retried into a duplicate. A file that cannot be stored fails that whole
email. The three routes are the only staff routes that take no actor. For the sweep the function
refuses a signed-in non-admin; an admin can run it by hand (`base44.functions.invoke('report-schedules')`)
to send whatever is due now. Base44 limits how many emails one address gets from the app per hour
(about three) — a person on several schedules at the same hour may get "Couldn't deliver to …" on
the later ones.

The workflow was created through the Base44 Apps API (`POST /api/apps/{app}/workflows`); its
definition is mirrored in `base44-portal/workflows/send-scheduled-reports.jsonc`. Runs:
`base44 workflows runs --app-id 6a91757327c7555d5f5a8f91`.

## Tooltips

Both ends use one component, `src/components/Hint.jsx` in the sandbox: `Hint` puts a tooltip on an
existing control (`wrap` for a button that can be disabled), `InfoHint` adds an info icon beside a
label or column header and also opens on tap. One `TooltipProvider` in `App.jsx` sets the delay.

- **Copy:** one short sentence, sentence case, no full stop, about 80 characters. Say what the
  thing does or means for the viewer.
- **Metrics are defined once:** each `METRIC_CATALOG` entry in `src/lib/metrics.js` carries its
  `hint`, and `metricHint(key)` serves every table, tile, chart and picker. Change a definition
  there, never at a call site.
- **Client portal:** the same rule as everything else a customer receives. No commission, markup,
  margin, internal tools or other clients. Commission wording lives only in the admin console.
- **Shared shapes:** `Tag`, `ConfirmAction`, `MultiFilter`, `SortTH`, `ChartCard`, `ChartSelect`,
  `MetricCard`, `ReportField` and `SectionHeader` take a `hint` prop. `LOGIN_STATES[state].hint`
  and `ROLES[role].tip` in `src/lib/portalPeople.js` are the state and role tooltips.
- **Radix trigger caveat:** a tooltip trigger merges its props into the child, which turns a
  function `className` (such as `NavLink`'s) into a string. Put the `Hint` on a wrapper or an
  inner element instead.

## Product analytics (super admins only)

_Admin console → Insights → Analytics_ (`/admin/analytics`) shows how both ends of DOT Analytics
are used: who is active, sessions and engaged time, pages, every tracked action, the AI assistant
(questions, cost, failures), reports and scheduled emails, API latency and errors, browser errors,
page speed, devices, who is online now, and the admin audit trail. Only `users.role =
'superadmin'` can read it: the seven `analytics*` ops call `requireSuperadmin()` and are not in
`ANALYTICS_CONSOLE_OPS`, so an admin gets "No such op"; the nav item and page are hidden from them
too.

```
browser tracker (src/lib/analytics.js) ──portalTrack / trackConsoleEvents──▶ app_events
API transport (src/server/api/http.ts) ──api_call per op, buffered──────────▶ app_events
settleReports ──report_email per scheduled send─────────────────────────────▶ app_events
```

- **Events** (`app_events`, DDL in `src/db/schema.ts`): one row each, written in buffered
  multi-row inserts off the request path (`src/server/fns/app-events.ts`). The tracker batches
  (25 events, 60 s, or the tab hiding) because every flush is one backend-function call.
- **Who is who:** a client's events go through `portalTrack` as that login; an admin's — including
  everything clicked while previewing a client — through `trackConsoleEvents` as the admin, with
  `view_as_email` naming the preview. `portalTrack` refuses inside `viewPortalAs`.
- **Internal traffic** (staff, previews, `@dotaudiences.com`, any address with a staff account) is
  left out of client figures unless _Include internal_ is on.
- **Privacy:** props carry counts, lengths and ids, never typed text; the AI questions shown are
  the ones `portal_chat_turns` already stores.
- **Retention:** 400 days, pruned once a day by the web process.
- **Read side:** `src/server/fns/app-analytics-queries.ts` documents every definition (sessions,
  engaged time, the funnel, how an AI turn maps to a client).

## Pushing a change

Writing the file into the sandbox **is** the deploy (auto-committed ~5s). Never run `base44 deploy`,
`functions deploy`, `create` or `scaffold` against it.

The sandbox is the preview; customers get a change only once it is **Published** in the builder.
A tab opened before a publish keeps running the old bundle, so `src/components/AppUpdater.jsx`
checks the published `index.html` every five minutes and when the tab comes back into view: on a
newer build, the next page change is a full load and an idle tab gets a _Reload_ prompt. Tabs still
on a build from before the updater shipped need one manual reload.

```bash
export BASE44_APP_ID=6a91757327c7555d5f5a8f91
cat base44-portal/functions/portal/entry.ts \
  | base44 sandbox write base44/functions/portal/entry.ts --overwrite --app-id "$BASE44_APP_ID" --json
cat base44-portal/client/portal.js \
  | base44 sandbox write src/api/portal.js --overwrite --app-id "$BASE44_APP_ID" --json
```

| this repo (source of truth for review)                 | the Base44 sandbox                              |
| ------------------------------------------------------ | ----------------------------------------------- |
| `base44-portal/functions/portal/entry.ts`              | `base44/functions/portal/entry.ts`              |
| `base44-portal/client/portal.js`                       | `src/api/portal.js`                             |
| `base44-portal/client/viewAs.js`                       | `src/lib/viewAs.js`                             |
| `base44-portal/client/staff.js`                        | `src/api/staff.js`                              |
| `base44-portal/functions/portal-stream/entry.ts`       | `base44/functions/portal-stream/entry.ts`       |
| `base44-portal/functions/staff-stream/entry.ts`        | `base44/functions/staff-stream/entry.ts`        |
| `base44-portal/functions/invite-email/entry.ts`        | `base44/functions/invite-email/entry.ts`        |
| `base44-portal/functions/report-schedules/entry.ts`    | `base44/functions/report-schedules/entry.ts`    |
| `base44-portal/functions/app-users/entry.ts`           | `base44/functions/app-users/entry.ts`           |
| `base44-portal/workflows/send-scheduled-reports.jsonc` | `base44/workflows/Send scheduled reports.jsonc` |

Secrets are already set on the app (`PORTAL_API_URL`, `PORTAL_API_TOKEN`, and `VPS_API_URL`,
`VPS_API_TOKEN` for `staff`, `report-schedules` and `app-users`). To rotate: change `/opt/meta-next/.env`,
`systemctl restart meta-web-next`, then re-set the Base44 secret.

```bash
BASE44_APP_ID=6a91757327c7555d5f5a8f91 base44 secrets list
```

## Deploying the server side

The portal API runs in the **staging** checkout, so `deploy.sh` needs its unit list and health
target overridden — it defaults to the live pair:

```bash
git push origin feat/base44-api && git push droplet feat/base44-api
ssh <droplet> "EXPECT=$(git rev-parse HEAD) APP_DIR=/opt/meta-next BRANCH=feat/base44-api \
  SERVICES=meta-web-next HEALTH=http://127.0.0.1:8789/login bash /opt/meta-next/deploy/deploy.sh"
```

`meta-sync` is deliberately not in that list: two workers would race on the same upsert keys and
split the Meta rate-limit budget. The single live worker keeps ingesting and the portal reads what
it writes.
