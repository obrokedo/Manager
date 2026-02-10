# Manager Instances

Lists server instances from `instances.yaml`.

## Local mode (default)

Reads `instances.yaml` from the workspace root.

## Remote mode (optional)

Set these settings to read from a remote host via SSH. The file is read from the remote user's home directory (`/home/<user>/instances.yaml`).

- `instances.remoteHost`: IP or hostname
- `instances.remoteUser`: SSH username
- `instances.remoteKeyPath`: Path to private key file

## instances.yaml format

```yaml
- instanceName: web-01
  startingPort: 8080
  buildName: build-2026-02-01
  installData: /opt/web-01
  status: running
  services:
    - type: web
      name: nginx
      port: 80
      status: running
      buildName: nginx-1.26.2
    - type: worker
      status: running
      buildName: jobs-2026.02.01
```

`services` is optional. Each service supports:

- `type` (required)
- `name` (optional)
- `port` (optional)
- `status`
- `buildName`
