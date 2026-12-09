# Microsoft-Decision-1.1 setup

whats-tube works without any AI model. When you want model-assisted ranking in *Heute Abend* and *Abend-Topf*, you can connect an existing `Microsoft-Decision-1.1` deployment in Microsoft Foundry. Unlike a generative chat model, `Microsoft-Decision-1.1` returns typed `score` and `choice` decisions rather than free-form text.

whats-tube never creates, modifies, or deletes Azure resources. You deploy the model in your own Azure subscription and point the app at its endpoint. For general environment variables and Docker secrets, see [configuration.md](configuration.md). For the project overview, see [README.md](../README.md).

## Prerequisites

You need an Azure subscription with access to [Microsoft Foundry](https://ai.azure.com), a Foundry project, and permission to deploy models (for example, the **Cognitive Services Contributor** role).

To keep latency low, place your Foundry resource in one of the preferred regions for `Microsoft-Decision-1.1`. Requests sent to other regions are routed to a preferred region.

| Geography | Preferred regions |
| --- | --- |
| Europe | Sweden Central (`swedencentral`), Spain Central (`spaincentral`) |
| United States | West US (`westus`), South Central US (`southcentralus`), Central US (`centralus`) |
| Asia Pacific | Australia East (`australiaeast`) |

## Step 1: Deploy Microsoft-Decision-1.1

Deploy the model either in the Foundry portal or through the Azure CLI. Both `GlobalStandard` and `DataZoneStandard` deployments work with whats-tube.

### Option A: Foundry portal

1. Open [Microsoft Foundry](https://ai.azure.com) and select your project.
2. Open **Model catalog** and search for `Microsoft-Decision-1.1`.
3. Select **Deploy**, choose a deployment name (for example `microsoft-decision-1-1`), and finish the deployment.
4. On the deployment details page, note the resource endpoint, the deployment name, and, if you use API-key authentication, the API key.

### Option B: Azure CLI

Replace `<ACCOUNT_NAME>`, `<RESOURCE_GROUP>`, and `<DEPLOYMENT_NAME>` with your own values. Switch `--sku-name` to `DataZoneStandard` if you want inference to stay within your regional data zone.

```bash
az cognitiveservices account deployment create \
  --name <ACCOUNT_NAME> \
  --resource-group <RESOURCE_GROUP> \
  --deployment-name <DEPLOYMENT_NAME> \
  --model-name "Microsoft-Decision-1.1" \
  --model-format Microsoft \
  --model-version "1" \
  --sku-name GlobalStandard \
  --sku-capacity 1
```

## Step 2: Build the endpoint URL

Set `DECISION_ENDPOINT` to your Foundry resource endpoint followed by `/providers/microsoft/v1/systemone`, and set `DECISION_DEPLOYMENT` to your deployment name (not necessarily the base model name):

```text
DECISION_ENDPOINT=https://<your-resource>.services.ai.azure.com/providers/microsoft/v1/systemone
DECISION_DEPLOYMENT=<your-deployment-name>
```

When `DECISION_AUTH=azure-cli` is used, whats-tube requires the endpoint host to be an Azure AI domain (`*.services.ai.azure.com`, `*.cognitiveservices.azure.com`, or `*.openai.azure.com`).

## Step 3: Choose an authentication mode

whats-tube supports two authentication modes and does not fall back automatically between them.

### Mode 1: API key (default, simplest)

API-key authentication works both locally (`npm start`) and in the lean default Docker image (`runtime`, ~350 MB). Add these variables to `.env`, `compose.override.yaml`, or Docker `*_FILE` secrets:

```dotenv
DECISION_AUTH=api-key
DECISION_ENDPOINT=https://<your-resource>.services.ai.azure.com/providers/microsoft/v1/systemone
DECISION_DEPLOYMENT=<your-deployment-name>
DECISION_API_KEY=<your-api-key>
```

### Mode 2: Microsoft Entra ID via Azure CLI

Use `DECISION_AUTH=azure-cli` when local API-key authentication is disabled by policy on your Foundry resource. Your signed-in account needs data-plane permission on the Foundry resource to invoke deployments.

**Local runs (`npm start`).** Sign in once with `az login` and select the target subscription. whats-tube reads your active Azure CLI session, keeps access tokens in memory only, checks tenant, audience (`https://cognitiveservices.azure.com`), and expiry, and refreshes tokens 2 minutes before expiry. The app never runs `az login` or switches profiles.

```dotenv
DECISION_AUTH=azure-cli
DECISION_ENDPOINT=https://<your-resource>.services.ai.azure.com/providers/microsoft/v1/systemone
DECISION_DEPLOYMENT=<your-deployment-name>
# Optional fail-closed guards (UUIDs):
DECISION_AZURE_TENANT=00000000-0000-0000-0000-000000000000
DECISION_AZURE_SUBSCRIPTION=00000000-0000-0000-0000-000000000000
```

**Docker Compose runs.** Enable Option C in `compose.override.yaml` (see [compose.override.example.yaml](../compose.override.example.yaml)). That block builds the optional `azure-cli` image stage (~1.3 GB) as `whats-tube:azure-cli` with `pull_policy: build` so `docker compose pull` never overwrites it with the remote `runtime` image.

1. Build the local image once:

   ```bash
   docker compose build
   ```

2. Mount a writable Azure CLI folder into `/home/node/.azure`:
   - On Linux hosts, you can mount `${HOME}/.azure:/home/node/.azure` (writable by UID `1000`).
   - On Windows and macOS hosts, host `~/.azure` token caches use DPAPI or Keychain and cannot be read inside Linux containers. Mount `./azure-config:/home/node/.azure` (git-ignored) and sign in once inside the container:

     ```bash
     docker compose run --rm whats-tube az login --use-device-code
     ```

3. Start or recreate the container:

   ```bash
   docker compose up -d --force-recreate whats-tube
   ```

Set `DECISION_AZURE_TENANT` and `DECISION_AZURE_SUBSCRIPTION` if you want whats-tube to fail closed whenever the active `az` context points to another tenant or subscription.

## Privacy and outbound data

When you enable model ranking in *Heute Abend* or run *Abend-Topf*, whats-tube sends ratings, personal notes, series progress, interests, fading "rather not" titles, candidate descriptions, and the optional pot wish text to your configured deployment. Local profile names are never sent. Do not put sensitive personal information into notes.

## Official reference

- [Deploy and use Microsoft-Decision-1.1 in Microsoft Foundry](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-microsoft-decision)
