#!/usr/bin/env bash
#
# Front Cloud Run with a Global External Application Load Balancer + Cloud Armor
# so the public endpoints (notably /api/log/error) get EDGE rate limiting that
# drops a flood before it reaches the service — the GCP-native replacement for
# the in-app limiter (CWE-770). This is a MIGRATION of three live prod domains
# (commcare.app, mcp.commcare.app, docs.commcare.app) off Cloud Run domain
# mappings onto the LB, so the cutover is outage-capable and partly manual
# (DNS lives at GoDaddy, not Cloud DNS).
#
# Recurring cost once the forwarding rules exist (Phase 2): ~$18/mo flat (one
# fee covers the first 5 forwarding rules; we use 4 — v4+v6 × :443+:80) +
# $0.008/GiB each way (LB) + $5/mo Armor policy + $1/mo per rule +
# $0.75/M requests. Standard Armor tier — NOT Managed Protection Plus.
#
# Layout: Phase 1 is already applied and is idempotent. Its scaffolding is
# additive, and it CONVERGES what acts on live traffic to the state written
# here: how the WAF reads a request body, the WAF rules (which are enforced,
# which are log-only) and the TLS floor. Phase 2 (cutover) and Phase 3 (rollback) are RUNBOOKS — read and
# run them by hand in a maintenance window. This script only (re)applies Phase 1
# and then prints the runbook.

set -euo pipefail

PROJECT="commcare-nova"
REGION="us-central1"
SERVICE="commcare-nova"
DOMAINS=(commcare.app mcp.commcare.app docs.commcare.app)

have() { gcloud "$@" >/dev/null 2>&1; }

echo "### Phase 1 — scaffolding, WAF rules and TLS floor (idempotent; converges live rules to this file)"

have compute addresses describe nova-lb-ip --global \
  || gcloud compute addresses create nova-lb-ip --global \
       --description="Nova LB anycast IP (Cloud Armor migration)"

# Read the ACTUAL allocated anycast IP back — never hardcode it. On a fresh
# project the create branch allocates a random global address, so the GoDaddy
# A-records + curl-verify in the runbook below must use whatever was assigned,
# not a stale literal. (Current prod value: 34.8.42.153.)
LB_IP="$(gcloud compute addresses describe nova-lb-ip --global --format='value(address)')"
echo "  nova-lb-ip = ${LB_IP}  (this is your GoDaddy A-record target)"

# The LB needs an IPv6 leg too: a browser on an IPv6-capable network (Happy
# Eyeballs) dials the AAAA target first, and a TLS-level failure there is
# TERMINAL — Chrome falls back to the A record only when the TCP connect itself
# fails, not when the handshake dies after connecting (ERR_CONNECTION_CLOSED).
# So every AAAA record must point at an address that serves these hosts' certs:
# this one. (Current prod value: 2600:1901:0:5ff1::.)
have compute addresses describe nova-lb-ipv6 --global \
  || gcloud compute addresses create nova-lb-ipv6 --global --ip-version=IPV6 \
       --description="Nova LB IPv6 anycast (pairs with nova-lb-ip; target of the AAAA records)"
LB_IPV6="$(gcloud compute addresses describe nova-lb-ipv6 --global --format='value(address)')"
echo "  nova-lb-ipv6 = ${LB_IPV6}  (this is your GoDaddy AAAA-record target)"

have compute network-endpoint-groups describe nova-neg --region="$REGION" \
  || gcloud compute network-endpoint-groups create nova-neg \
       --region="$REGION" --network-endpoint-type=serverless \
       --cloud-run-service="$SERVICE"

have compute backend-services describe nova-backend --global \
  || gcloud compute backend-services create nova-backend \
       --global --load-balancing-scheme=EXTERNAL_MANAGED

gcloud compute backend-services add-backend nova-backend --global \
  --network-endpoint-group=nova-neg --network-endpoint-group-region="$REGION" 2>/dev/null \
  || true # already attached

have compute url-maps describe nova-url-map \
  || gcloud compute url-maps create nova-url-map --default-service=nova-backend

have compute security-policies describe nova-armor \
  || gcloud compute security-policies create nova-armor \
       --description="Edge rate limiting for Nova public endpoints"

# ── WAF request parsing ─────────────────────────────────────────────────────
# A body sent as `application/json` (every MCP call, the chat route) is read as
# JSON, so a WAF signature judges each value on its own. Without this the whole
# body is read as one URL-encoded string and the JSON punctuation itself
# matches signatures: Google's guidance for any policy in front of a JSON API.
# A body React sends as `text/plain` (a Server Action call) is not JSON to the
# WAF either way.
gcloud compute security-policies update nova-armor --json-parsing=STANDARD

# ── Preconfigured WAF rules ─────────────────────────────────────────────────
# `waf_rule` holds one rule's whole state: priority, mode, expression. Every
# run CONVERGES each rule to its line below (unlike the create-only guards
# elsewhere in this script), so which rules deny and which only log lives in
# this file, not in an operator's memory. A log-only rule runs with
# `--preview`: it evaluates every request and LOGS what it would deny
# (jsonPayload.previewSecurityPolicy) but takes no action.
#
# A request that matches several log-only rules is logged under the
# lowest-numbered one only, so a higher-numbered rule's log undercounts it. The
# rule whose matches are being judged therefore takes the lowest number, and a
# request counts as clean for a rule only when it has no previewed match at all.
#
# ENFORCED (deny 403):
#   110 lfi, the one signature that reads only the URL path (930130: a
#       restricted file name such as `.env` or `.git/`). No query, header,
#       cookie or body can match it, and no Nova path holds such a name. This
#       is what turns away the scanners asking for /.env and /.git/config. It
#       is opted in by id, which takes sensitivity 0.
#   130 cve-canary at sensitivity 1 — the Log4j exploit signatures, on every
#       request. Nova runs no Java, so this protects nothing Nova runs; it
#       denies a known exploit string and nothing else. Sensitivity 1 evaluates
#       signatures rated 1 and no others, so this rule does NOT cover the React
#       signatures in the same set (95).
#
# LOG-ONLY, because it has not yet judged this app's traffic:
#   95 cve-canary React signatures — the exploit for the React Server
#       Components remote code execution (CVE-2025-55182), which is the canary
#       that concerns a Next.js app. Google rates them sensitivity 0, which no
#       sensitivity level includes, so they run only when opted in by id. The
#       expression is the one Google documents for them; the signature set
#       comes last in it because the verbose log names the matched signature
#       only for the last sub-expression evaluated. The set also lists ids
#       000003 and 000004, which Google documents nowhere; they stay out until
#       it does.
#
# LOG-ONLY, because each one reads this app's own requests as an attack and a
# 403 on a person's real work costs more than the edge defense is worth. The
# app's defense for these is its own: validated input, bound SQL parameters, no
# user text in a shell command or a file path, and auth.
#   100 rce — MCP tool calls, chat and expressions carry XPath and prose that
#       read as Unix command injection (CRS 932xxx).
#   111 lfi, every signature — 930120 reads the `.profile` in Google's
#       `userinfo.profile` scope, which every sign-in callback carries in its
#       query, as an operating-system file name. 930100 and 930110 read a
#       parent reference (`../name`) as path traversal wherever it appears: in
#       an XPath in a body, in a query, in a header, in a cookie.
#   120 protocolattack — a body framed by newlines reads as header injection
#       (921150): a Server Action with a non-plain-JSON argument, which React
#       encodes as multipart/form-data, and the Sentry envelope. The raw-body
#       upload routes (lookup CSV, lookup workbook parts) have no logged
#       traffic to judge by.
#
# To enforce a log-only rule: confirm its previewed matches over real use are
# all hostile (opt the offending signature out in its expression if one is
# not), then change its mode here and run this script.
waf_rule() {
  local prio="$1" mode="$2" expr="$3" preview="--preview"
  [[ "$mode" == "enforce" ]] && preview="--no-preview"
  local verb="create"
  gcloud compute security-policies rules describe "$prio" \
    --security-policy=nova-armor >/dev/null 2>&1 && verb="update"
  gcloud compute security-policies rules "$verb" "$prio" \
    --security-policy=nova-armor \
    --expression="$expr" --action=deny-403 "$preview"
}

waf_rule 95 preview \
  "(has(request.headers['next-action']) || has(request.headers['rsc-action-id']) || request.headers['content-type'].contains('multipart/form-data') || request.headers['content-type'].contains('application/x-www-form-urlencoded')) && evaluatePreconfiguredWaf('cve-canary', {'sensitivity': 0, 'opt_in_rule_ids': ['google-mrs-v202512-id000001-rce', 'google-mrs-v202512-id000002-rce']})"
waf_rule 100 preview \
  "evaluatePreconfiguredWaf('rce-v33-stable', {'sensitivity': 1})"
waf_rule 110 enforce \
  "evaluatePreconfiguredWaf('lfi-v33-stable', {'sensitivity': 0, 'opt_in_rule_ids': ['owasp-crs-v030301-id930130-lfi']})"
waf_rule 111 preview \
  "evaluatePreconfiguredWaf('lfi-v33-stable', {'sensitivity': 1})"
waf_rule 120 preview \
  "evaluatePreconfiguredWaf('protocolattack-v33-stable', {'sensitivity': 1})"
waf_rule 130 enforce \
  "evaluatePreconfiguredWaf('cve-canary', {'sensitivity': 1})"

# ── Per-IP throttle on the Sentry browser-error relay — priority 90 ──────────
# `/api/monitoring` relays the browser SDK's error envelope and can burst, so
# cap it per-IP at 1200 req / 60s (the same ceiling as the site-wide rule below
# — NOT the tighter 60/60s on /api/log/error). Exact-path `==` (NOT `.matches`,
# an unanchored substring) keeps the rule scoped to this one path.
# LOAD-BEARING for every enforced WAF rule: this terminal-allow throttle sits at
# a LOWER priority than rules 95-130, so the Sentry envelope skips the WAF. The
# envelope is newline-delimited text/plain, which trips CRS 921150 in
# protocolattack (120). While 120 is log-only that bypass is moot, but do NOT
# remove/renumber/widen rule 90 without first confirming 120 is still log-only,
# or every browser error report begins 403ing (silently — Sentry can't report
# its own ingest 403).
gcloud compute security-policies rules describe 90 --security-policy=nova-armor >/dev/null 2>&1 \
  || gcloud compute security-policies rules create 90 \
       --security-policy=nova-armor \
       --expression="request.path == '/api/monitoring'" \
       --action=throttle \
       --rate-limit-threshold-count=1200 --rate-limit-threshold-interval-sec=60 \
       --conform-action=allow --exceed-action=deny-429 --enforce-on-key=IP

# Per-IP throttle on the public client-error relay → 429 once over 60 req / 60s.
# Add more rules (one per protected path) the same way; each is +$1/mo.
gcloud compute security-policies rules describe 1000 --security-policy=nova-armor >/dev/null 2>&1 \
  || gcloud compute security-policies rules create 1000 \
       --security-policy=nova-armor \
       --expression="request.path.matches('/api/log/error')" \
       --action=throttle \
       --rate-limit-threshold-count=60 --rate-limit-threshold-interval-sec=60 \
       --conform-action=allow --exceed-action=deny-429 --enforce-on-key=IP

gcloud compute backend-services update nova-backend --global --security-policy=nova-armor

# Site-wide per-IP ceiling — DDoS backstop for EVERY path (the rule above is the
# tighter, path-specific limit). ENFORCED in prod (1200 req / 60s per IP). For a
# BRAND-NEW deployment, append `--preview` here first and watch `enforcedAction`
# logs before `--no-preview` — frontline-worker clinics often sit behind one
# shared NAT, so calibrate the threshold against real traffic before enforcing.
gcloud compute security-policies rules describe 2000 --security-policy=nova-armor >/dev/null 2>&1 \
  || gcloud compute security-policies rules create 2000 \
       --security-policy=nova-armor --src-ip-ranges="*" \
       --action=throttle \
       --rate-limit-threshold-count=1200 --rate-limit-threshold-interval-sec=60 \
       --conform-action=allow --exceed-action=deny-429 --enforce-on-key=IP

# TLS floor: with no policy the LB runs Google's COMPATIBLE profile from TLS 1.0
# up. `nova-tls` makes 1.2 the minimum with the MODERN cipher set (forward
# secrecy only; TLS 1.3 stays on). The proxy exists only
# after the Phase 2 cutover, whose create command attaches the policy itself;
# the update here keeps an existing proxy on it.
have compute ssl-policies describe nova-tls --global \
  || gcloud compute ssl-policies create nova-tls --global \
       --profile=MODERN --min-tls-version=1.2 \
       --description="Nova LB: TLS 1.2 minimum"
if have compute target-https-proxies describe nova-https-proxy --global; then
  gcloud compute target-https-proxies update nova-https-proxy --global \
    --ssl-policy=nova-tls --global-ssl-policy
fi

# HTTP->HTTPS redirect: the LB serves only :443, so a :80 hit needs this 301
# (Cloud Run's domain mapping did the upgrade before; the LB won't without it).
have compute url-maps describe nova-redirect-map \
  || gcloud compute url-maps import nova-redirect-map --global --quiet --source=/dev/stdin <<'YAML'
name: nova-redirect-map
defaultUrlRedirect:
  httpsRedirect: true
  redirectResponseCode: MOVED_PERMANENTLY_DEFAULT
  stripQuery: false
YAML
have compute target-http-proxies describe nova-http-proxy --global \
  || gcloud compute target-http-proxies create nova-http-proxy \
       --url-map=nova-redirect-map --global

# Zero-downtime cert: validate via a DNS authorization (a CNAME you add at
# GoDaddy) so the cert goes ACTIVE BEFORE you move any A record.
gcloud services enable certificatemanager.googleapis.com
for pair in "root:commcare.app" "mcp:mcp.commcare.app" "docs:docs.commcare.app"; do
  name="nova-dnsauth-${pair%%:*}"; domain="${pair##*:}"
  have certificate-manager dns-authorizations describe "$name" \
    || gcloud certificate-manager dns-authorizations create "$name" --domain="$domain"
done
have certificate-manager certificates describe nova-cert \
  || gcloud certificate-manager certificates create nova-cert \
       --domains="commcare.app,mcp.commcare.app,docs.commcare.app" \
       --dns-authorizations="nova-dnsauth-root,nova-dnsauth-mcp,nova-dnsauth-docs"

echo
echo "================================================================"
echo " GoDaddy records — add these CNAMEs now (validates the cert,"
echo " does NOT move traffic). Cert goes ACTIVE a few minutes after."
echo "================================================================"
for a in nova-dnsauth-root nova-dnsauth-mcp nova-dnsauth-docs; do
  gcloud certificate-manager dns-authorizations describe "$a" \
    --format="value(dnsResourceRecord.name, dnsResourceRecord.type, dnsResourceRecord.data)"
done

cat <<EOF

================================================================
 Phase 2 — CUTOVER (run by hand, in a maintenance window)
================================================================
 0. Add the 3 CNAMEs above at GoDaddy. Wait for ACTIVE:
      gcloud certificate-manager certificates describe nova-cert \\
        --format='value(managed.state)'    # → ACTIVE

 1. Build the HTTPS front + the :80 redirect (all four forwarding rules sit in
    the first-5 bracket, so this is the ~\$18/mo step):
      gcloud certificate-manager maps create nova-cert-map
      gcloud certificate-manager maps entries create nova-cert-map-entry \\
        --map=nova-cert-map --certificates=nova-cert --set-primary   # primary (catch-all) entry; --hostname takes a real FQDN, not '*'
      gcloud compute target-https-proxies create nova-https-proxy \\
        --url-map=nova-url-map --certificate-map=nova-cert-map \\
        --ssl-policy=nova-tls --global-ssl-policy
      gcloud compute forwarding-rules create nova-fr --global \\
        --load-balancing-scheme=EXTERNAL_MANAGED \\
        --target-https-proxy=nova-https-proxy --address=nova-lb-ip --ports=443
      gcloud compute forwarding-rules create nova-fr-v6 --global \\
        --load-balancing-scheme=EXTERNAL_MANAGED \\
        --target-https-proxy=nova-https-proxy --address=nova-lb-ipv6 --ports=443
      # :80 -> 301 https (nova-http-proxy/nova-redirect-map already exist)
      gcloud compute forwarding-rules create nova-fr-http --global \\
        --load-balancing-scheme=EXTERNAL_MANAGED \\
        --target-http-proxy=nova-http-proxy --address=nova-lb-ip --ports=80
      gcloud compute forwarding-rules create nova-fr-http-v6 --global \\
        --load-balancing-scheme=EXTERNAL_MANAGED \\
        --target-http-proxy=nova-http-proxy --address=nova-lb-ipv6 --ports=80

 2. VERIFY via the IPs before touching DNS (cert + Armor + Cloud Run path):
      curl -sv --resolve commcare.app:443:${LB_IP} https://commcare.app/ -o /dev/null
      # IPv6 leg too — from an IPv6-capable network (a dual-stack GCE VM works):
      curl -gsv --resolve "commcare.app:443:[${LB_IPV6}]" https://commcare.app/ -o /dev/null
   Confirm 200/expected, valid cert, and that a >60/min burst to
   /api/log/error returns 429.

 3. Cut GoDaddy DNS — point each host at the LB (apex takes bare-name records):
      commcare.app        A     ${LB_IP}
      commcare.app        AAAA  ${LB_IPV6}
      mcp.commcare.app    A     ${LB_IP}
      mcp.commcare.app    AAAA  ${LB_IPV6}
      docs.commcare.app   A     ${LB_IP}
      docs.commcare.app   AAAA  ${LB_IPV6}
   ⚠ DELETE every record the Cloud Run domain mappings had you create — above
   all the apex's four ghs AAAA records (2001:4860:4802:3x::15). Once the
   mappings are gone (step 4), that ghs frontend has no cert for these hosts
   and closes the connection mid-TLS-handshake, so a leftover AAAA hard-breaks
   every IPv6-capable browser (ERR_CONNECTION_CLOSED, no IPv4 fallback — see
   the nova-lb-ipv6 comment in Phase 1) while IPv4-only networks keep working,
   which hides the breakage from most testers.
   Wait for propagation; re-verify each host over real DNS, on v4 AND v6.

 4. Remove the now-bypassed Cloud Run domain mappings:
      for d in ${DOMAINS[*]}; do
        gcloud beta run domain-mappings delete --domain="\$d" --region=${REGION} -q
      done

 5. Close the back door — make the LB the ONLY ingress (else the run.app URL
    bypasses Armor). Do this LAST, after DNS is verified through the LB:
      gcloud run services update ${SERVICE} --region=${REGION} \\
        --ingress=internal-and-cloud-load-balancing

================================================================
 Phase 3 — ROLLBACK (if the cutover misbehaves)
================================================================
 - Revert ingress:   gcloud run services update ${SERVICE} --region=${REGION} --ingress=all
 - Recreate mappings: gcloud beta run domain-mappings create --service=${SERVICE} \\
                        --domain=<host> --region=${REGION}   (per host)
 - Revert GoDaddy DNS to the prior targets (apex → Google's 216.239.3x.21 A set
   + 2001:4860:4802:3x::15 AAAA set; mcp/docs → ghs.googlehosted.com CNAME).
   The LB resources can stay; deleting the forwarding rules stops the \$18/mo:
      gcloud compute forwarding-rules delete \\
        nova-fr nova-fr-http nova-fr-v6 nova-fr-http-v6 --global -q
EOF
