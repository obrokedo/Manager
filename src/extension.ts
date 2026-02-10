import * as fs from "fs";
import * as vscode from "vscode";
import * as yaml from "js-yaml";
import { Client } from "ssh2";
import { exec } from "child_process";

interface ServerInstance {
  instanceName: string;
  startingPort: number;
  buildName?: string;
  installData?: string;
  status?: string;
  services: ServiceDefinition[];
}

interface ServiceDefinition {
  type: string;
  name?: string;
  port?: number;
  status?: string;
  buildName?: string;
}

class InstanceItem extends vscode.TreeItem {
  constructor(public readonly data: ServerInstance) {
    super(
      data.instanceName,
      data.services.length > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None
    );

    const port = Number.isFinite(data.startingPort) ? `:${data.startingPort}` : "";
    const status = data.status ? ` • ${data.status}` : "";
    this.description = `${port}${status}`.trim();

    const details: string[] = [];
    if (data.startingPort !== undefined) details.push(`Port: ${data.startingPort}`);
    if (data.buildName) details.push(`Build: ${data.buildName}`);
    if (data.installData) details.push(`Install: ${data.installData}`);
    if (data.status) details.push(`Status: ${data.status}`);
    details.push(`Services: ${data.services.length}`);
    this.tooltip = details.join("\n");

    this.contextValue = "instance";
  }
}

class ServiceItem extends vscode.TreeItem {
  constructor(
    public readonly data: ServiceDefinition,
    public readonly parentInstanceName: string
  ) {
    super(data.name?.trim() || data.type, vscode.TreeItemCollapsibleState.None);

    const descriptionParts: string[] = [];
    if (data.name) descriptionParts.push(data.type);
    if (data.port !== undefined) descriptionParts.push(`:${data.port}`);
    if (data.status) descriptionParts.push(data.status);
    if (data.buildName) descriptionParts.push(data.buildName);
    this.description = descriptionParts.join(" • ");

    const details: string[] = [];
    details.push(`Instance: ${parentInstanceName}`);
    details.push(`Type: ${data.type}`);
    if (data.name) details.push(`Name: ${data.name}`);
    if (data.port !== undefined) details.push(`Port: ${data.port}`);
    if (data.status) details.push(`Status: ${data.status}`);
    if (data.buildName) details.push(`Build: ${data.buildName}`);
    this.tooltip = details.join("\n");

    this.contextValue = "service";
    this.iconPath = new vscode.ThemeIcon("symbol-method");
  }
}

type InstancesTreeItem = InstanceItem | ServiceItem;

class InstancesProvider implements vscode.TreeDataProvider<InstancesTreeItem> {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<InstancesTreeItem | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly output = vscode.window.createOutputChannel("Instances");
  private hasShownNoWorkspaceMessage = false;

  constructor(private readonly instancesUri?: vscode.Uri) {}

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: InstancesTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: InstancesTreeItem): Promise<InstancesTreeItem[]> {
    if (element instanceof ServiceItem) {
      return [];
    }

    if (element instanceof InstanceItem) {
      return element.data.services.map(
        (service) => new ServiceItem(service, element.data.instanceName)
      );
    }

    if (!this.instancesUri) {
      if (!this.hasShownNoWorkspaceMessage) {
        this.hasShownNoWorkspaceMessage = true;
        this.output.appendLine("Open a workspace folder to load instances.yaml.");
      }
      return [];
    }

    try {
      const text = await this.readInstancesYaml();
      const parsed = yaml.load(text);

      if (!Array.isArray(parsed)) {
        this.output.appendLine("instances.yaml must be a YAML list of server entries.");
        return [];
      }

      return this.parseInstances(parsed).map((item) => new InstanceItem(item));
    } catch (err) {
      if ((err as { code?: string }).code === "FileNotFound") {
        this.output.appendLine("instances.yaml not found in the workspace root.");
        return [];
      }
      this.output.appendLine(`Failed to read instances.yaml: ${String(err)}`);
      return [];
    }
  }

  private parseInstances(parsed: unknown[]): ServerInstance[] {
    return parsed.map((item) => this.parseInstance(item)).filter((item): item is ServerInstance => !!item);
  }

  private parseInstance(item: unknown): ServerInstance | undefined {
    if (!this.isRecord(item)) {
      return undefined;
    }

    const instanceName = typeof item.instanceName === "string" ? item.instanceName.trim() : "";
    if (!instanceName) {
      return undefined;
    }

    const startingPort = this.parseNumber(item.startingPort);
    if (startingPort === undefined) {
      return undefined;
    }

    const services = Array.isArray(item.services)
      ? item.services
          .map((service) => this.parseService(service))
          .filter((service): service is ServiceDefinition => !!service)
      : [];

    return {
      instanceName,
      startingPort,
      buildName: this.optionalString(item.buildName),
      installData: this.optionalString(item.installData),
      status: this.optionalString(item.status),
      services
    };
  }

  private parseService(item: unknown): ServiceDefinition | undefined {
    if (!this.isRecord(item)) {
      return undefined;
    }

    const type = typeof item.type === "string" ? item.type.trim() : "";
    if (!type) {
      return undefined;
    }

    return {
      type,
      name: this.optionalString(item.name),
      port: this.parseNumber(item.port),
      status: this.optionalString(item.status),
      buildName: this.optionalString(item.buildName)
    };
  }

  private optionalString(value: unknown): string | undefined {
    if (typeof value !== "string") {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private parseNumber(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim().length > 0) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
    return undefined;
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  private async readInstancesYaml(): Promise<string> {
    if (!this.instancesUri) {
      throw new Error("No workspace folder is open.");
    }

    const config = vscode.workspace.getConfiguration();
    const remoteHost = (config.get<string>("instances.remoteHost") || "").trim();
    const remoteUser = (config.get<string>("instances.remoteUser") || "").trim();
    const remoteKeyPath = (config.get<string>("instances.remoteKeyPath") || "").trim();

    if (!remoteHost) {
      const data = await vscode.workspace.fs.readFile(this.instancesUri);
      return Buffer.from(data).toString("utf8");
    }

    if (!remoteUser || !remoteKeyPath) {
      throw new Error("Remote host set but remoteUser or remoteKeyPath is missing.");
    }

    const key = await fs.promises.readFile(remoteKeyPath, "utf8");
    const remotePath = `/home/${remoteUser}/instances.yaml`;

    return await new Promise<string>((resolve, reject) => {
      const client = new Client();

      client
        .on("ready", () => {
          client.sftp((sftpErr, sftp) => {
            if (sftpErr || !sftp) {
              client.end();
              reject(sftpErr ?? new Error("Failed to start SFTP session."));
              return;
            }

            sftp.readFile(remotePath, (readErr, data) => {
              client.end();
              if (readErr) {
                reject(readErr);
                return;
              }
              resolve(data.toString("utf8"));
            });
          });
        })
        .on("error", (err) => {
          reject(err);
        })
        .connect({
          host: remoteHost,
          username: remoteUser,
          privateKey: key
        });
    });
  }

  async runAction(action: "start" | "stop" | "restart" | "upgrade", item?: InstancesTreeItem): Promise<void> {
    if (!(item instanceof InstanceItem)) {
      return;
    }

    const instanceName = item.data.instanceName;
    const config = vscode.workspace.getConfiguration();
    const remoteHost = (config.get<string>("instances.remoteHost") || "").trim();
    const remoteUser = (config.get<string>("instances.remoteUser") || "").trim();
    const remoteKeyPath = (config.get<string>("instances.remoteKeyPath") || "").trim();

    this.output.show(true);
    this.output.appendLine(`Running '${action}' for ${instanceName}...`);

    if (!remoteHost) {
      await this.runLocal(action, instanceName);
      return;
    }

    if (!remoteUser || !remoteKeyPath) {
      throw new Error("Remote host set but remoteUser or remoteKeyPath is missing.");
    }

    await this.runRemote(action, instanceName, remoteHost, remoteUser, remoteKeyPath);
  }

  private async runLocal(action: string, instanceName: string): Promise<void> {
    const workspace = vscode.workspace.workspaceFolders?.[0];
    const cwd = workspace?.uri.fsPath;
    const command = `${action} ${instanceName} ${action}`;

    await new Promise<void>((resolve, reject) => {
      exec(command, (err, stdout, stderr) => {
        if (stdout) this.output.appendLine(stdout.trim());
        if (stderr) this.output.appendLine(stderr.trim());
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  private async runRemote(
    action: string,
    instanceName: string,
    remoteHost: string,
    remoteUser: string,
    remoteKeyPath: string
  ): Promise<void> {
    const key = await fs.promises.readFile(remoteKeyPath, "utf8");
    const command = `${action} ${instanceName} ${action}`;

    await new Promise<void>((resolve, reject) => {
      const client = new Client();

      client.on("ready", () => {
          client.exec(command, (execErr, stream) => {
            if (execErr || !stream) {
              client.end();
              reject(execErr ?? new Error("Failed to start remote command."));
              return;
            }

            stream.on("close", (code: number) => {
                client.end();
                if (code && code !== 0) {
                  reject(new Error(`Remote command exited with code ${code}`));
                  return;
                }
                resolve();
              })
              .on("data", (data: Buffer) => {
                this.output.appendLine(data.toString("utf8").trim());
              })
              .stderr.on("data", (data: Buffer) => {
                this.output.appendLine(data.toString("utf8").trim());
              });
          });
        })
        .on("error", (err) => {
          reject(err);
        })
        .connect({
          host: remoteHost,
          username: remoteUser,
          privateKey: key
        });
    });
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const workspace = vscode.workspace.workspaceFolders?.[0];
  const instancesUri = workspace ? vscode.Uri.joinPath(workspace.uri, "instances.yaml") : undefined;
  const provider = new InstancesProvider(instancesUri);

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("instancesView", provider),
    vscode.commands.registerCommand("instances.refresh", () => provider.refresh()),
    vscode.commands.registerCommand("instances.start", (item?: InstanceItem) =>
      provider.runAction("start", item)
    ),
    vscode.commands.registerCommand("instances.stop", (item?: InstanceItem) =>
      provider.runAction("stop", item)
    ),
    vscode.commands.registerCommand("instances.restart", (item?: InstanceItem) =>
      provider.runAction("restart", item)
    ),
    vscode.commands.registerCommand("instances.upgrade", (item?: InstanceItem) =>
      provider.runAction("upgrade", item)
    )
  );

  if (workspace) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(workspace, "instances.yaml")
    );
    watcher.onDidChange(() => provider.refresh());
    watcher.onDidCreate(() => provider.refresh());
    watcher.onDidDelete(() => provider.refresh());
    context.subscriptions.push(watcher);
  }
}

export function deactivate(): void {}
