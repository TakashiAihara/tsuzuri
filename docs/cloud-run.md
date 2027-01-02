# Running on Cloud Run, Neon and R2

tsuzuri without a server of your own: articles and everything you did with them in a Cloudflare R2 bucket, PostgreSQL at Neon, and the code on Google Cloud Run, where it runs when somebody reads and once an hour to fetch. [design/serverless.md](design/serverless.md) says why these three.

> Not yet run against the real services. The commands have been checked against gcloud's own syntax and the script against a stand-in for it, the parts of tsuzuri in containers with the same limits.

## Who does what

An agent can do most of this, and some of it only you: open the accounts, accept their terms, enter a card, sign in with `gcloud auth login`, make the sign-in page, and type the keys. So start the script yourself, in a terminal of your own: it asks for the keys there, and an agent that started it would have to be given them. Everything else can be prepared, looked at and repaired by an agent, from this page alone.

## Before

Three accounts, all with a free tier that is enough for about 120,000 articles:

1. **Neon.** A project in AWS US West (Oregon) with PostgreSQL 18. Under **Connect**, turn **Connection pooling** off and copy the connection string. The pooled one refuses a setting tsuzuri starts with.
2. **Cloudflare.** An R2 bucket, and an R2 API token with *Object Read & Write* for that bucket. It shows an access key ID, a secret access key and the address for S3 clients. For semantic search also a Workers AI token, from the Workers AI page under **Use REST API**.
3. **Google Cloud.** A project with billing. A card has to be there even if nothing is ever charged; set a [budget alert](https://console.cloud.google.com/billing/budgets) if you want to hear of it when something is.

Cloud Run goes where the database is, because a page costs several queries and one trip to you. Oregon (`us-west1`) is the default: it is among the regions with the lower price, and the free gigabyte of traffic counts only from North America. For another one, pass `--region` and create the Neon project next to it.

## The settings

Everything that is not a key goes into a file, `cloud-run.env`, one setting to a line. Git ignores a file of that name in the checkout. All settings of the [README](../README.md#configuration) work, except `LOOPS_ENABLED`, `SPOOL_ENABLED`, `HOST` and `PORT`, which have one right value here.

```bash
TSUZURI_STORAGE=s3://my-bucket
AWS_ENDPOINT_URL_S3=https://<account id>.r2.cloudflarestorage.com

# Semantic search and ranking, on Workers AI
EMBEDDING_PROVIDER=openai-compatible
EMBEDDING_BASE_URL=https://api.cloudflare.com/client/v4/accounts/<account id>/ai/v1
EMBEDDING_MODEL=@cf/baai/bge-m3
# A request may hold 60,000 tokens there
EMBEDDING_BATCH_SIZE=8

CLUSTERING_ENABLED=true
INTEREST_SCORING_ENABLED=true
```

Keys do not belong in it, and the script refuses a file that has one of these. It asks for each of them once, without showing it, and keeps it in Google's Secret Manager:

| Key | Asked for |
| --- | --- |
| `DATABASE_URL` | always: the string from Neon |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | always: the two from the R2 token |
| `EMBEDDING_API_KEY` | when `EMBEDDING_PROVIDER` is set: the Workers AI token |
| `CHAT_API_KEY` | when `CHAT_PROVIDER` is set |
| `FETCH_SECRET_<NAME>` | when the file has a `FETCH_SECRET_<NAME>_ORIGIN` |

Six are free. Each one more costs a few cents a month.

## Coming from a daemon of your own

Skip this if you start from nothing.

1. Bring it to the same version as what you are about to deploy and start it once.
2. Run `tsuzuri rebuild` and wait for its answer, which can take minutes. It writes to the storage what the models made and is still only in the database.
3. Note what `tsuzuri doctor` says, to compare with later.
4. Stop it, and leave it stopped. Two installations that fetch into one storage overwrite each other's state.
5. If its storage is a directory (`file://`), copy that into the bucket, for example with the AWS CLI and the keys of the R2 token:

   ```bash
   aws s3 sync ./data s3://my-bucket --endpoint-url https://<account id>.r2.cloudflarestorage.com
   ```

Embeddings belong to the model and the provider that made them. If the old daemon asked another one, they are made anew, which Workers AI does for free for about 10,000 neurons, or 9 million tokens, a day.

## Deploying

With [gcloud](https://cloud.google.com/sdk/docs/install) signed in, or in [Cloud Shell](https://shell.cloud.google.com), where it is already:

```bash
git clone https://github.com/TakashiAihara/tsuzuri
cd tsuzuri
scripts/cloud-run.sh --project <project id> cloud-run.env
```

It makes what is missing and can be started again at any point, so if something stops it, fix that and start it again. If what was wrong is a key, say so with `--replace-secret <NAME>`, or the stored one is used again. In this order:

1. Turns on the APIs it needs, and makes three service accounts: one runs the code, one builds it, one is for the CLI.
2. Asks for the keys.
3. Builds the image from the source you have checked out.
4. Creates the job and runs it once, for up to an hour or so, which fills the database from the bucket. It asks first whether another tsuzuri is still running on it. Cloud Shell ends a session after 40 minutes without a key press. The round goes on without it, and the script, started again, waits for it.
5. Asks you to make a sign-in page, which Google allows only in the browser. Projects that belong to an organization do not need one.
6. Starts the service behind that sign-in, and lets in the account you are signed in with and nobody else.
7. Starts the job every hour from then on.

At the end it prints the address, and the two lines that make the CLI and the MCP server use it.

To go back to the old daemon, pause the schedule (`gcloud scheduler jobs pause tsuzuri-round --location=us-west1`), wait until `gcloud run jobs executions list --job=tsuzuri-round --region=us-west1` shows nothing running, and start it again. Everything you read in between is in the bucket, and `tsuzuri rebuild` on the old daemon brings it back. If you had to copy a directory, point `TSUZURI_STORAGE` at the bucket from then on.

## Afterwards

| To | Do |
| --- | --- |
| Update | `git pull`, then the same command. It asks for nothing. Leave labels and subscriptions alone meanwhile: for a moment the old and the new version both answer, and each has its own copy of the list |
| Change a setting | Edit `cloud-run.env`, then the same command |
| Change a key | The same command with `--replace-secret <NAME>`, more than once for keys that belong together, like the two of an R2 token. The old version is destroyed |
| Mend a sign-in page that Google calls invalid | The same command with `--new-sign-in` |
| Fetch now | `gcloud run jobs execute tsuzuri-round --region=us-west1 --wait` |
| See what a round did | `gcloud run jobs executions list --job=tsuzuri-round --region=us-west1`, and its log in the console |
| Let somebody else in | `gcloud iap web add-iam-policy-binding --resource-type=cloud-run --service=tsuzuri --region=us-west1 --role=roles/iap.httpsResourceAccessor --member=user:<address>`. They see and change the same as you |

The `gcloud` commands on this page have the default region in them, and mean the project that gcloud is set to: `gcloud config set project <project id>`. The script finds the region by itself after the first time.

To take everything off Google Cloud, delete the project. The articles stay in the bucket.

Two things differ from a daemon that is always up. The first page after a while takes longer, because Cloud Run and Neon have to wake. And work that goes on after an answer, like `tsuzuri reindex --embedding-model`, stands still while nobody asks for anything; the next rounds do it.
