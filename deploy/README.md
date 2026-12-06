# Hosted cast: three GCP VMs

One image (`deploy/Dockerfile`, built from the repo root) on three VMs in three regions of one Google Cloud project:

| VM (zone, static IP)                              | Processes          | Public URL                             |
| ------------------------------------------------- | ------------------ | -------------------------------------- |
| `understudy-lead` (europe-west4-a, 34.7.101.137)  | cast member `lead` | https://lead-34-7-101-137.sslip.io/mcp |
|                                                   | Stage Manager      | https://sm-34-7-101-137.sslip.io       |
| `understudy-u1` (us-east4-a, 34.11.9.85)          | cast member `u1`   | https://u1-34-11-9-85.sslip.io/mcp     |
| `understudy-u2` (asia-southeast1-b, 34.21.149.91) | cast member `u2`   | https://u2-34-21-149-91.sslip.io/mcp   |
|                                                   | the Audience       | none (outbound only)                   |

Each VM runs Caddy in front (Let's Encrypt; sslip.io names resolve to the IP inside them, so no DNS setup). Exactly
**one** process per cast key and one Stage Manager: two copies of a cast key would audition twice, and two Stage Managers
would race the `accounts[...]` writes. The Stage Manager shares the lead's VM: a kill stops only the lead's container,
not the VM.

The image holds no keys (`.dockerignore` keeps `.env` out). `deploy/host-secrets.mjs <role>` reads the root `.env` and
writes only that host's secrets as NAME=VALUE lines into a pipe; it refuses to print to a terminal.

## First deploy

The commands below take your project ID from `GCP_PROJECT`; set it once per shell:

```bash
export GCP_PROJECT=<your-project-id>
```

Stop every local cast member, Stage Manager and Audience first: a local process would race the hosted ones.

VMs (once each): Debian 12, e2-small, a static IP, network tag `understudy-web` (firewall rule `understudy-allow-web`
opens 80/443), and a startup script that installs docker.io and creates `/opt/understudy` (mode 700).

Image and script, for each VM (`<vm> <zone>`: `understudy-lead europe-west4-a`, `understudy-u1 us-east4-a`,
`understudy-u2 asia-southeast1-b`):

```bash
docker buildx build --platform linux/amd64 -f deploy/Dockerfile -t understudy:t7 --load .
docker save understudy:t7 | gzip -1 | gcloud compute ssh <vm> --project "$GCP_PROJECT" --zone <zone> --quiet --command 'gunzip | sudo docker load'
gcloud compute scp deploy/gcp/up.sh <vm>:/tmp/up.sh --project "$GCP_PROJECT" --zone <zone>
gcloud compute ssh <vm> --project "$GCP_PROJECT" --zone <zone> --command 'sudo install -m 700 /tmp/up.sh /opt/understudy/up.sh'
```

Secrets ( `/opt/understudy/<role>.env`):

```bash
node deploy/host-secrets.mjs lead | gcloud compute ssh understudy-lead --project "$GCP_PROJECT" --zone europe-west4-a --quiet --command "sudo tee /opt/understudy/lead.env >/dev/null"
node deploy/host-secrets.mjs stage-manager | gcloud compute ssh understudy-lead --project "$GCP_PROJECT" --zone europe-west4-a --quiet --command "sudo tee /opt/understudy/stage-manager.env >/dev/null"
node deploy/host-secrets.mjs u1 | gcloud compute ssh understudy-u1 --project "$GCP_PROJECT" --zone us-east4-a --quiet --command "sudo tee /opt/understudy/u1.env >/dev/null"
node deploy/host-secrets.mjs u2 | gcloud compute ssh understudy-u2 --project "$GCP_PROJECT" --zone asia-southeast1-b --quiet --command "sudo tee /opt/understudy/u2.env >/dev/null"
node deploy/host-secrets.mjs audience | gcloud compute ssh understudy-u2 --project "$GCP_PROJECT" --zone asia-southeast1-b --quiet --command "sudo tee /opt/understudy/audience.env >/dev/null"
```

Start, in this order (the Stage Manager first: members hand it their hot wallets on boot; a member that boots before
it retries with backoff). `up.sh` is safe to re-run: it replaces that VM's containers and keeps Caddy's certificates.

```bash
gcloud compute ssh understudy-lead --project "$GCP_PROJECT" --zone europe-west4-a --command 'sudo MEMBER=lead MEMBER_HOST=lead-34-7-101-137.sslip.io SM_HOST=sm-34-7-101-137.sslip.io STAGE_MANAGER_URL=https://sm-34-7-101-137.sslip.io bash /opt/understudy/up.sh'
gcloud compute ssh understudy-u1 --project "$GCP_PROJECT" --zone us-east4-a --command 'sudo MEMBER=u1 MEMBER_HOST=u1-34-11-9-85.sslip.io STAGE_MANAGER_URL=https://sm-34-7-101-137.sslip.io bash /opt/understudy/up.sh'
gcloud compute ssh understudy-u2 --project "$GCP_PROJECT" --zone asia-southeast1-b --command 'sudo MEMBER=u2 MEMBER_HOST=u2-34-21-149-91.sslip.io AUDIENCE=1 STAGE_MANAGER_URL=https://sm-34-7-101-137.sslip.io bash /opt/understudy/up.sh'
```

If the stage still names a local endpoint, the first in line after the named member takes the first hosted stage.

## Operating

- Who's on stage: `pnpm --filter @understudy/cast status`
- Pull the plug from the CLI: `pnpm --filter @understudy/cast kill` (resolves the endpoint from ENS, POSTs `/kill`).
  The member exits 42; its supervisor brings it back as an understudy after 120 s.
- Scheduled kill: a systemd timer on `understudy-u2` presses the site's public "Pull the plug" route every 40 min
  (`deploy/gcp/pull-timer.sh`; no secret on the VM). Pause it while recording:
  `gcloud compute ssh understudy-u2 --project "$GCP_PROJECT" --zone asia-southeast1-b --command 'sudo systemctl stop understudy-pull.timer'`
  (`start` resumes it; the next press is then 40 min later).
- Logs: `sudo docker logs -f <lead|u1|u2|stage-manager|audience|caddy>` on the VM that runs it.
- Health: `curl https://<member host>/health` (term, on stage, hot wallet listed), `curl https://sm-34-7-101-137.sslip.io/health`.
- Stop everything: `gcloud compute instances stop understudy-lead --project "$GCP_PROJECT" --zone europe-west4-a`, and
  the same for `understudy-u1` (us-east4-a) and `understudy-u2` (asia-southeast1-b). Static IPs keep the sslip.io names
  valid across stop/start.
