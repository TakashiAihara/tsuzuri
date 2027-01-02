#!/usr/bin/env bash
# Puts tsuzuri on Google Cloud Run: a service that answers, a job that does a
# round, and a schedule that starts the job every hour. Everything it needs in
# the project it makes, and what is there already it leaves or updates, so the
# same command also installs an update.
#
#   scripts/cloud-run.sh [--project ID] [--region REGION] cloud-run.env
#   scripts/cloud-run.sh --replace-secret DATABASE_URL cloud-run.env
#
# docs/cloud-run.md says what has to exist before, and what goes in the file.
#
# Keys are never in the file, in an argument or on the screen: they are asked
# for once and kept in Secret Manager.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

say() { printf '\n== %s\n' "$*" >&2; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

project=""
region=us-west1
replace=""
settings=""
while [ $# -gt 0 ]; do
  case "$1" in
    --project) project=${2:?--project needs an id}; shift 2 ;;
    --region) region=${2:?--region needs a name}; shift 2 ;;
    --replace-secret) replace=${2:?--replace-secret needs a name}; shift 2 ;;
    -*) fail "unknown option $1" ;;
    *) settings=$1; shift ;;
  esac
done
[ -n "$settings" ] || fail "name the file with the settings; see docs/cloud-run.md"
[ -f "$settings" ] || fail "$settings does not exist"

# ---- The settings ----------------------------------------------------------

setting() { sed -n "s/^$1=//p" "$settings" | tail -1 | sed "s/^[\"']//; s/[\"']\$//"; }
is_on() { local value; value=$(setting "$1"); [ -n "$value" ] && [ "$value" != none ]; }

[ -n "$(setting TSUZURI_STORAGE)" ] || fail "TSUZURI_STORAGE=s3://<bucket> is missing in $settings"
[ -n "$(setting AWS_ENDPOINT_URL_S3)" ] || fail "AWS_ENDPOINT_URL_S3 is missing in $settings"

keys=(DATABASE_URL AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY)
is_on EMBEDDING_PROVIDER && keys+=(EMBEDDING_API_KEY)
is_on CHAT_PROVIDER && keys+=(CHAT_API_KEY)
# A key for a rule is announced by the site it is for.
while read -r name; do keys+=("$name"); done \
  < <(sed -n 's/^\(FETCH_SECRET_[A-Z0-9_]*\)_ORIGIN=.*/\1/p' "$settings")

for key in "${keys[@]}"; do
  ! grep -q "^$key=" "$settings" || fail "take $key out of $settings: keys are asked for, not read from a file"
done
# These are what makes it run here at all.
for fixed in LOOPS_ENABLED SPOOL_ENABLED HOST PORT; do
  ! grep -q "^$fixed=" "$settings" || fail "take $fixed out of $settings: it has one right value here"
done
if [ -n "$replace" ]; then
  [[ " ${keys[*]} " == *" $replace "* ]] || fail "$replace is none of: ${keys[*]}"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
{
  # gcloud takes the file as it is, but not a line that says nothing.
  grep -E '^[A-Z]' "$settings"
  grep -q '^AWS_REGION=' "$settings" || echo 'AWS_REGION=auto'
  echo 'LOOPS_ENABLED=false'
} > "$work/settings.env"

# ---- The project -----------------------------------------------------------

account=$(gcloud config get-value account 2>/dev/null)
[ -n "$account" ] || fail "sign in first: gcloud auth login"
[ -n "$project" ] || project=$(gcloud config get-value project 2>/dev/null)
[ -n "$project" ] || fail "name the project: --project ID"
export CLOUDSDK_CORE_PROJECT=$project CLOUDSDK_CORE_DISABLE_PROMPTS=1

say "Project $project, region $region, as $account"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com cloudscheduler.googleapis.com \
  secretmanager.googleapis.com iap.googleapis.com iamcredentials.googleapis.com \
  cloudresourcemanager.googleapis.com
number=$(gcloud projects describe "$project" --format='value(projectNumber)')

# One identity runs the code and starts it, one builds it, and one is what the
# CLI signs in as. None of them has a key that could be lost.
runner=tsuzuri@$project.iam.gserviceaccount.com
builder=tsuzuri-build@$project.iam.gserviceaccount.com
client=tsuzuri-cli@$project.iam.gserviceaccount.com
for email in "$runner" "$builder" "$client"; do
  gcloud iam service-accounts describe "$email" >/dev/null 2>&1 ||
    gcloud iam service-accounts create "${email%%@*}" --display-name="${email%%@*}"
done

# A new account, like any change of who may do what, takes a moment to be known
# everywhere.
patiently() {
  local try
  for try in 1 2 3 4 5 6 7 8; do
    "$@" >/dev/null 2>"$work/error" && return
    sleep "${RETRY_SECONDS:-15}"
  done
  cat "$work/error" >&2
  fail "gave up after $try tries: ${*:1:5} ..."
}
grant() { patiently gcloud projects add-iam-policy-binding "$project" --condition=None --member="$1" --role="$2"; }
grant "serviceAccount:$builder" roles/cloudbuild.builds.builder
# An owner does not have these two by being the owner.
grant "user:$account" roles/iap.admin
grant "user:$account" roles/iap.settingsAdmin

# ---- The keys --------------------------------------------------------------

say "Keys"
for key in "${keys[@]}"; do
  secret=tsuzuri-$key
  exists=true
  gcloud secrets describe "$secret" >/dev/null 2>&1 || exists=false
  if [ "$exists" = false ] || [ "$key" = "$replace" ]; then
    printf '%s (not shown): ' "$key" >&2
    IFS= read -rs value || true
    printf '\n' >&2
    [ -n "$value" ] || fail "$key is empty"
    [ "$exists" = true ] || gcloud secrets create "$secret" --replication-policy=automatic
    # printf is part of the shell, so the key is no argument of any process.
    printf '%s' "$value" | gcloud secrets versions add "$secret" --data-file=-
    unset value
    # A version costs as long as it is there, and the old key is of no use.
    gcloud secrets versions list "$secret" --filter='state!=DESTROYED' --sort-by=~createTime \
      --format='value(name)' | tail -n +2 |
      while read -r version; do gcloud secrets versions destroy "$version" --secret="$secret" </dev/null; done
  fi
  patiently gcloud secrets add-iam-policy-binding "$secret" \
    --member="serviceAccount:$runner" --role=roles/secretmanager.secretAccessor
done
secrets=$(for key in "${keys[@]}"; do printf ',%s=tsuzuri-%s:latest' "$key" "$key"; done)
secrets=${secrets#,}

# ---- The image -------------------------------------------------------------

say "Image"
gcloud artifacts repositories describe tsuzuri --location="$region" >/dev/null 2>&1 ||
  gcloud artifacts repositories create tsuzuri --location="$region" --repository-format=docker
# Two are kept, the one that runs and the one before, to stay below 0.5 GB.
cat > "$work/cleanup.json" <<'JSON'
[
  { "name": "keep-two", "action": { "type": "Keep" }, "mostRecentVersions": { "keepCount": 2 } },
  { "name": "delete-the-rest", "action": { "type": "Delete" }, "condition": { "tagState": "any" } }
]
JSON
gcloud artifacts repositories set-cleanup-policies tsuzuri --location="$region" \
  --policy="$work/cleanup.json" --no-dry-run >/dev/null
image=$region-docker.pkg.dev/$project/tsuzuri/tsuzuri:$(date -u +%Y%m%d-%H%M%S)
cat > "$work/build.yaml" <<YAML
steps:
  - name: gcr.io/cloud-builders/docker
    args: [build, -t, "$image", .]
images: ["$image"]
options:
  logging: CLOUD_LOGGING_ONLY
YAML
gcloud builds submit . --config="$work/build.yaml" \
  --service-account="projects/$project/serviceAccounts/$builder"

# ---- The rounds ------------------------------------------------------------

say "Job"
gcloud run jobs deploy tsuzuri-round --region="$region" --image="$image" \
  --command=bun --args=run,apps/daemon/src/round.ts \
  --env-vars-file="$work/settings.env" --set-secrets="$secrets" \
  --service-account="$runner" --cpu=1 --memory=512Mi --max-retries=0 --task-timeout=15m

first=false
gcloud run services describe tsuzuri --region="$region" >/dev/null 2>&1 || first=true
if [ "$first" = true ]; then
  cat >&2 <<'TEXT'

The first round fills the database from the storage and starts fetching. Only one
installation may fetch at a time, so a daemon that uses this storage has to be
stopped now.
TEXT
  printf 'Is no other tsuzuri running on it? [y/N] ' >&2
  read -r answer || true
  [ "$answer" = y ] || fail "nothing has been started; run this again when it is stopped"
  if ! gcloud run jobs execute tsuzuri-round --region="$region" --wait \
    --update-env-vars=ROUND_MAX_SECONDS=1800 --task-timeout=2h; then
    # Not always a reason to stop: a model that has answered enough for a day
    # fails a round as well, and the next ones go on from there.
    cat >&2 <<TEXT

The first round ended with an error. Its log says with which:
  https://console.cloud.google.com/run/jobs/details/$region/tsuzuri-round/executions?project=$project
TEXT
    printf 'Go on without it? [y/N] ' >&2
    read -r answer || true
    [ "$answer" = y ] || fail "start this again when it is solved; it goes on from here"
  fi
fi

# ---- Who may come in -------------------------------------------------------

# Google asks a project that belongs to no organization for a sign-in page of its
# own, which can only be made in the console.
organization=$(gcloud projects get-ancestors "$project" --format='value(type)' | grep -x organization || true)
if [ -z "$organization" ] &&
  [ -z "$(gcloud iap settings get --project="$project" --format='value(accessSettings.oauthSettings.clientId)')" ]; then
  say "Sign-in page"
  cat >&2 <<TEXT
Three things to do once in the browser:

1. https://console.cloud.google.com/auth/branding?project=$project
   Get started: any name, your address, audience External.
2. https://console.cloud.google.com/auth/clients/create?project=$project
   Application type "Web application", any name, Create. Copy the client ID and the secret.
3. Open the client again and add this redirect URI, with its ID in place of ID:
   https://iap.googleapis.com/v1/oauth/clientIds/ID:handleRedirect

TEXT
  printf 'Client ID: ' >&2
  read -r client_id || true
  printf 'Client secret (not shown): ' >&2
  IFS= read -rs client_secret || true
  printf '\n' >&2
  [ -n "$client_id" ] && [ -n "$client_secret" ] || fail "both are needed; run this again to continue here"
  (umask 077; printf 'accessSettings:\n  oauthSettings:\n    clientId: "%s"\n    clientSecret: "%s"\n' \
    "$client_id" "$client_secret" > "$work/iap.yaml")
  unset client_secret
  patiently gcloud iap settings set "$work/iap.yaml" --project="$project"
fi

say "Service"
# One instance at most, because the subscription list is kept in its memory.
gcloud run deploy tsuzuri --region="$region" --image="$image" --port=8787 \
  --env-vars-file="$work/settings.env" --set-secrets="$secrets" \
  --service-account="$runner" --cpu=1 --memory=512Mi --min-instances=0 --max-instances=1 \
  --no-allow-unauthenticated --iap
# deploy does this as well, but gives up when the project is new to IAP.
patiently gcloud run services add-iam-policy-binding tsuzuri --region="$region" \
  --member="serviceAccount:service-$number@gcp-sa-iap.iam.gserviceaccount.com" --role=roles/run.invoker
for member in "user:$account" "serviceAccount:$client"; do
  patiently gcloud iap web add-iam-policy-binding --resource-type=cloud-run --region="$region" \
    --service=tsuzuri --member="$member" --role=roles/iap.httpsResourceAccessor
done
patiently gcloud iam service-accounts add-iam-policy-binding "$client" \
  --member="user:$account" --role=roles/iam.serviceAccountTokenCreator

# ---- The schedule ----------------------------------------------------------

say "Schedule"
patiently gcloud run jobs add-iam-policy-binding tsuzuri-round --region="$region" \
  --member="serviceAccount:$runner" --role=roles/run.invoker
# Left as it is once it exists, so that a pause or another interval stays.
gcloud scheduler jobs describe tsuzuri-round --location="$region" >/dev/null 2>&1 ||
  gcloud scheduler jobs create http tsuzuri-round --location="$region" --schedule='7 * * * *' \
    --uri="https://run.googleapis.com/v2/projects/$project/locations/$region/jobs/tsuzuri-round:run" \
    --http-method=POST --oauth-service-account-email="$runner"

url=$(gcloud run services describe tsuzuri --region="$region" --format='value(status.url)')
cat >&2 <<TEXT

Done. In a browser:

  $url/ui/

For the CLI and the MCP server, where gcloud is signed in as $account:

  export TSUZURI_ENDPOINT=$url
  export TSUZURI_TOKEN_COMMAND='gcloud auth print-access-token --impersonate-service-account=$client --scopes=openid,https://www.googleapis.com/auth/userinfo.email'
TEXT
