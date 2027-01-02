#!/usr/bin/env bash
# Puts tsuzuri on Google Cloud Run: a service that answers, a job that does a
# round, and a schedule that starts the job every hour. Everything it needs in
# the project it makes, and what is there already it leaves or updates, so the
# same command also installs an update.
#
#   scripts/cloud-run.sh [--project ID] [--region REGION] cloud-run.env
#   scripts/cloud-run.sh --replace-secret DATABASE_URL cloud-run.env
#   scripts/cloud-run.sh --new-sign-in cloud-run.env
#
# docs/cloud-run.md says what has to exist before, and what goes in the file.
#
# Keys are never in the file, in an argument or on the screen: they are asked
# for once and kept in Secret Manager.
set -euo pipefail

say() { printf '\n== %s\n' "$*" >&2; }
fail() { printf 'error: %s\n' "$*" >&2; exit 1; }

project=""
region=""
replace=()
new_sign_in=false
settings=""
while [ $# -gt 0 ]; do
  case "$1" in
    --project) project=${2:?--project needs an id}; shift 2 ;;
    --region) region=${2:?--region needs a name}; shift 2 ;;
    --replace-secret) replace+=("${2:?--replace-secret needs a name}"); shift 2 ;;
    --new-sign-in) new_sign_in=true; shift ;;
    -*) fail "unknown option $1" ;;
    *) settings=$1; shift ;;
  esac
done
[ -n "$settings" ] || fail "name the file with the settings; see docs/cloud-run.md"
[ -f "$settings" ] || fail "$settings does not exist"
settings=$(cd "$(dirname "$settings")" && pwd)/$(basename "$settings")
# What is built is the checkout this script is in.
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# ---- The settings ----------------------------------------------------------

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Read once, here, into the form gcloud takes literally, so that what is checked
# is what is sent. A line that is not understood is named by its number, since it
# may hold a key.
names=" "
tab=$(printf '\t')
number_of_line=0
while IFS= read -r line || [ -n "$line" ]; do
  number_of_line=$((number_of_line + 1))
  line=${line%$'\r'}
  line=${line#"${line%%[! $tab]*}"}
  case "$line" in '' | '#'*) continue ;; esac
  [[ $line =~ ^(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$ ]] ||
    fail "line $number_of_line of $settings is not NAME=value"
  name=${BASH_REMATCH[2]}
  value=${BASH_REMATCH[3]}
  case "$value" in
    \"*\"* | \'*\'*)
      quote=${value:0:1}
      value=${value:1}
      value=${value%%"$quote"*} ;;
    '#'*) value="" ;;
    *)
      value=${value%%[ $tab]#*}
      value=${value%"${value##*[! $tab]}"} ;;
  esac
  case "$name" in
    FETCH_SECRET_*_ORIGIN)
      # The daemon would not start with another.
      [[ $name =~ ^FETCH_SECRET_[A-Z][A-Z0-9_]*_ORIGIN$ && $name != *_ORIGIN_ORIGIN ]] ||
        fail "$name: the name of a key is capitals, digits and underscores, and does not end in _ORIGIN" ;;
    DATABASE_URL | *_API_KEY | AWS_*KEY* | AWS_SESSION_TOKEN | FETCH_SECRET_*)
      fail "take $name out of $settings: keys are asked for, not read from a file" ;;
    LOOPS_ENABLED | SPOOL_ENABLED | HOST | PORT)
      fail "take $name out of $settings: it has one right value here" ;;
  esac
  case "$names" in *" $name "*) fail "$name is in $settings twice" ;; esac
  # An empty line in .env.example's style means the default.
  [ -n "$value" ] || continue
  names="$names$name "
  value=${value//\\/\\\\}
  printf '%s: "%s"\n' "$name" "${value//\"/\\\"}" >> "$work/settings.yaml"
done < "$settings"
touch "$work/settings.yaml"

setting() { sed -n "s/^$1: \"\(.*\)\"\$/\1/p" "$work/settings.yaml"; }
is_on() { case "$(setting "$1")" in '' | none) return 1 ;; esac; }

case "$(setting TSUZURI_STORAGE)" in
  s3://*/* | s3://) fail "$settings has to say TSUZURI_STORAGE=s3://<bucket>, with nothing behind it" ;;
  s3://*) ;;
  *) fail "$settings has to say TSUZURI_STORAGE=s3://<bucket>" ;;
esac
[ -n "$(setting AWS_ENDPOINT_URL_S3)" ] || fail "AWS_ENDPOINT_URL_S3 is missing in $settings"
[ -n "$(setting AWS_REGION)" ] || echo 'AWS_REGION: "auto"' >> "$work/settings.yaml"
echo 'LOOPS_ENABLED: "false"' >> "$work/settings.yaml"

# A round may take its time once to fetch and twice to load, and then a moment.
round_seconds=$(setting ROUND_MAX_SECONDS)
round_seconds=${round_seconds:-300}
case "$round_seconds" in *[!0-9]* | 0*) fail "ROUND_MAX_SECONDS is a number of seconds" ;; esac

for model in EMBEDDING CHAT; do
  ! is_on "${model}_PROVIDER" && continue
  for name in "${model}_BASE_URL" "${model}_MODEL"; do
    [ -n "$(setting "$name")" ] || fail "${model}_PROVIDER needs $name as well, in $settings"
  done
done

keys=(DATABASE_URL AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY)
! is_on EMBEDDING_PROVIDER || keys+=(EMBEDDING_API_KEY)
! is_on CHAT_PROVIDER || keys+=(CHAT_API_KEY)
# A key for a rule is announced by the site it is for.
while read -r name; do keys+=("$name"); done \
  < <(sed -n 's/^\(FETCH_SECRET_[A-Za-z0-9_]*\)_ORIGIN: .*/\1/p' "$work/settings.yaml")
for name in ${replace[@]+"${replace[@]}"}; do
  case " ${keys[*]} " in *" $name "*) ;; *) fail "$name is none of: ${keys[*]}" ;; esac
done

# ---- The project -----------------------------------------------------------

account=$(gcloud config get-value account 2>/dev/null)
[ -n "$account" ] || fail "sign in first: gcloud auth login"
[ -n "$project" ] || project=$(gcloud config get-value project 2>/dev/null)
[ -n "$project" ] || fail "name the project: --project ID"
export CLOUDSDK_CORE_PROJECT=$project CLOUDSDK_CORE_DISABLE_PROMPTS=1

say "Project $project, as $account"
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com cloudscheduler.googleapis.com \
  secretmanager.googleapis.com iap.googleapis.com iamcredentials.googleapis.com \
  cloudresourcemanager.googleapis.com

# An API that was just turned on, a new account and a change of who may do what
# take a moment to be known everywhere.
patiently() {
  local try
  for try in 1 2 3 4 5 6 7 8; do
    "$@" >/dev/null 2>"$work/error" && return
    sleep "${RETRY_SECONDS:-15}"
  done
  cat "$work/error" >&2
  fail "gave up after $try tries: ${*:1:5} ..."
}
# Two installations on one bucket would undo each other's work, so a region that
# was chosen once stays. Until the first round is over there is only the job.
patiently gcloud run services list
found() { gcloud run "$1" list --format='value(metadata.name,region)' | awk -v name="$2" '$1 == name { print $2; exit }'; }
service_in=$(found services tsuzuri)
installed=${service_in:-$(found jobs tsuzuri-round)}
region=${region:-${installed:-us-west1}}
[ -z "$installed" ] || [ "$installed" = "$region" ] || fail "tsuzuri is in $installed already"
say "Region $region"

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

grant() { patiently gcloud projects add-iam-policy-binding "$project" --condition=None --member="$1" --role="$2"; }
grant "serviceAccount:$builder" roles/cloudbuild.builds.builder
# What IAP calls the service as. gcloud makes it only in its beta commands, which
# are not installed everywhere, so this asks the API. The token is no argument.
iap_agent() {
  { printf 'Authorization: Bearer '; gcloud auth print-access-token; } |
    curl -fsS -X POST -H @- -H 'Content-Length: 0' \
      "https://serviceusage.googleapis.com/v1beta1/projects/$number/services/iap.googleapis.com:generateServiceIdentity"
}
patiently iap_agent
# An owner does not have these two by being the owner.
grant "user:$account" roles/iap.admin
grant "user:$account" roles/iap.settingsAdmin

# ---- The keys --------------------------------------------------------------

say "Keys"
for key in "${keys[@]}"; do
  secret=tsuzuri-$key
  gcloud secrets describe "$secret" >/dev/null 2>&1 ||
    gcloud secrets create "$secret" --replication-policy=automatic
  stored=$(gcloud secrets versions list "$secret" --filter='state=ENABLED' --format='value(name)' --limit=1)
  case " ${replace[*]-} " in *" $key "*) stored="" ;; esac
  if [ -z "$stored" ]; then
    printf '%s (not shown): ' "$key" >&2
    IFS= read -rs value || true
    printf '\n' >&2
    # What came along with the key from where it was copied.
    value=${value//[[:space:]]/}
    [ -n "$value" ] || fail "$key is empty"
    if [ "$key" = DATABASE_URL ]; then
      case "$value" in
        postgres://* | postgresql://*) ;;
        *) fail "DATABASE_URL has to start with postgres:// or postgresql://, with nothing around it" ;;
      esac
      case "$value" in
        *-pooler.*) fail "this is Neon's pooled connection; copy the one with connection pooling off" ;;
      esac
    fi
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
build() {
  gcloud builds submit . --config="$work/build.yaml" \
    --service-account="projects/$project/serviceAccounts/$builder"
}
# The identity may be a minute old, and not known everywhere yet.
build || { sleep "${RETRY_SECONDS:-60}"; build; }

# ---- The rounds ------------------------------------------------------------

deploy_job() {
  say "Job"
  gcloud run jobs deploy tsuzuri-round --region="$region" --image="$image" \
    --command=bun --args=run,apps/daemon/src/round.ts \
    --env-vars-file="$work/settings.yaml" --set-secrets="$secrets" \
    --service-account="$runner" --cpu=1 --memory=512Mi --max-retries=0 \
    --task-timeout="$((round_seconds * 2 + 300))s"
}

if [ -z "$service_in" ]; then
  deploy_job
  cat >&2 <<'TEXT'

The first round fills the database from the storage and starts fetching. Only one
installation may fetch at a time, so a daemon that uses this storage has to be
stopped now.
TEXT
  printf 'Is no other tsuzuri running on it? [y/N] ' >&2
  read -r answer || true
  [ "$answer" = y ] || fail "nothing has been started; run this again when it is stopped"
  # One that is still at it, because this was stopped while it waited, goes on by
  # itself. A second would end at once and look like a first round that is done.
  while
    running=$(gcloud run jobs executions list --job=tsuzuri-round --region="$region" \
      --format='value(status.runningCount)') || fail "whether a round is running could not be found out"
    case "$running" in *[1-9]*) ;; *) false ;; esac
  do
    echo 'A round is running. Waiting for it to end.' >&2
    sleep "${RETRY_SECONDS:-60}"
  done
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
    [ "$answer" = y ] || fail "start this again when it is solved; for a wrong key, with --replace-secret <NAME>"
  fi
fi

# ---- Who may come in -------------------------------------------------------

# Google asks a project that belongs to no organization for a sign-in page of its
# own, which can only be made in the console.
organization=$(gcloud projects get-ancestors "$project" --format='value(type)' | grep -x organization || true)
client_id=$(gcloud iap settings get --project="$project" --format='value(accessSettings.oauthSettings.clientId)')
if [ "$new_sign_in" = true ] || { [ -z "$organization" ] && [ -z "$client_id" ]; }; then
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
  client_id=${client_id//[[:space:]]/}
  client_secret=${client_secret//[[:space:]]/}
  case "$client_id" in
    *.apps.googleusercontent.com) ;;
    *) fail "a client ID ends in .apps.googleusercontent.com; start this again to continue here" ;;
  esac
  [ -n "$client_secret" ] || fail "the secret is needed as well; start this again to continue here"
  (umask 077; printf 'accessSettings:\n  oauthSettings:\n    clientId: "%s"\n    clientSecret: "%s"\n' \
    "$client_id" "$client_secret" > "$work/iap.yaml")
  unset client_secret
  patiently gcloud iap settings set "$work/iap.yaml" --project="$project"
fi

say "Service"
# One instance at most, because the subscription list is kept in its memory.
gcloud run deploy tsuzuri --region="$region" --image="$image" --port=8787 \
  --env-vars-file="$work/settings.yaml" --set-secrets="$secrets" \
  --service-account="$runner" --cpu=1 --memory=512Mi --min-instances=0 --max-instances=1 \
  --timeout=15m \
  --no-allow-unauthenticated --iap
# After the service, which does not take a version or settings that it cannot
# start with. The rounds then go on as they were.
[ -z "$service_in" ] || deploy_job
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

If Google says there that the client is invalid, the ID or the secret was not
right: start this again with --new-sign-in. If it says that the app is being
tested, add your address as a test user:
https://console.cloud.google.com/auth/audience?project=$project

For the CLI and the MCP server, where gcloud is signed in as $account:

  export TSUZURI_ENDPOINT=$url
  export TSUZURI_TOKEN_COMMAND='gcloud auth print-access-token --impersonate-service-account=$client --scopes=openid,https://www.googleapis.com/auth/userinfo.email'
TEXT
