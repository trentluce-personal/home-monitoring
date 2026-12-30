# Host provisioning workflow

Use when installing or re-imaging a home-lab host (Debian/Ubuntu) and setting
up SSH access. The procedure is the `host-provisioning` skill; this workflow is
the dispatcher's phase plan. Provisioning is physical and owner-attended: the
agent prepares the USB-carried bootstrap script and runbook, but cannot write
the installer USB, move it to the host, or run the console bootstrap.

## Roles

| Phase | Owner | Notes |
| --- | --- | --- |
| Prepare | feature-implementer | Write the bootstrap script and public-key file under `projects/<repo>/<work>/scripts/` with LF endings. |
| Physical install | owner | Write the installer USB, install the OS, reformat the USB, copy the bootstrap, run the console script. |
| Verify | dispatcher / repo-inspector | `forge_host_inventory`, `forge_host_status`, `forge_host_logs`; fallback read-only SSH checks. |
| Restart | ui-deployer / owner | `forge_host_restart_request` only when needed; owner confirms via the `question` tool and `ui-deployer` calls `forge_host_approve` / `forge_host_reject` (Forge UI approve is the manual fallback only). |
| Record | dispatcher | Session ledger summary and next step. |

## Phases

1. **Prepare the bootstrap.** Load `host-provisioning`. Confirm the host, OS,
   hostname, admin user, and data disk (if any). Write
   `projects/<repo>/<work>/scripts/bootstrap-<host>.sh` and
   `agent-host-authorized_keys` (public keys only, never private keys or
   tokens) with LF line endings. The script is idempotent, logs to
   `/var/log/agent-host-bootstrap.log`, keeps the console as the recovery path,
   never formats a data disk unless `FORMAT_DATA_DISK=1` and `DATA_DISK` are
   set, and never disables password SSH unless a valid public key was installed.
2. **Hand off the physical steps.** The owner writes the Debian netinst USB,
   installs the OS, reformats the USB as FAT32/exFAT (for example `AGENTBOOT`),
   copies the bootstrap script and public key, runs
   `sudo bash /mnt/usb/bootstrap-<host>.sh` as root on the host, reboots if the
   network changed, and verifies SSH from the admin machine. Do not claim the
   agent can perform these steps.
3. **Verify the host.** Once online, use `forge_host_inventory` (managed),
   `forge_host_status` (units), and `forge_host_logs`. If the Forge tools are
   unavailable, run the read-only SSH checks from the admin machine (key login
   works, password login fails, `hostnamectl`, `ip -brief addr`,
   `getent hosts deb.debian.org`, `sudo docker run --rm hello-world`,
   `sudo ufw status verbose`). Remove the USB and temporary script copy; install
   durable keys and remove the bootstrap key.
4. **Restart only if needed.** Request a restart with
   `forge_host_restart_request`; confirm with the owner via the `question` tool
   and have `ui-deployer` call `forge_host_approve` with the request id (or
   `forge_host_reject` on `Stop here`). The Forge UI approve button is the
   manual fallback only; do not send the owner there. No self-approval without
   owner `question`-tool confirmation. Never restart `docker.service`,
   `ssh.service`, or `sshd.service`.
5. **Record.** Write the session ledger summary with the host, script revision,
   checks run, and any unverified step.

## Gates and stop conditions

- Provisioning is physical and owner-attended; the agent prepares artifacts and
  the runbook only.
- Only public keys go on the USB; never passwords, private keys, or tokens.
- `dd` and `mkfs` target whole devices; confirm with `lsblk` first.
- Never format a data disk unless `FORMAT_DATA_DISK=1` and `DATA_DISK` are
  explicitly set.
- Never disable password SSH unless a valid public key was installed.
- Host restarts are confirmed via the `question` tool and executed with
  `forge_host_approve`/`forge_host_reject`; Forge UI approve is the manual
  fallback only. Prod secrets remain Forge UI approvals.
- Never restart `docker.service`, `ssh.service`, or `sshd.service`.

## Related

- Skill: `host-provisioning` (`../skills/host-provisioning/SKILL.md`)
- Guide: [host-ops guide](../projects/home-monitoring/host-ops/README.md)
- Workflows: [release-promotion](release-promotion.md), [feature-delivery](feature-delivery.md)
