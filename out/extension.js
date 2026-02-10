"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const fs = require("fs");
const vscode = require("vscode");
const yaml = require("js-yaml");
const ssh2_1 = require("ssh2");
const child_process_1 = require("child_process");
class InstanceItem extends vscode.TreeItem {
    constructor(data) {
        super(data.instanceName, data.services.length > 0
            ? vscode.TreeItemCollapsibleState.Collapsed
            : vscode.TreeItemCollapsibleState.None);
        this.data = data;
        const port = Number.isFinite(data.startingPort) ? `:${data.startingPort}` : "";
        const status = data.status ? ` • ${data.status}` : "";
        this.description = `${port}${status}`.trim();
        const details = [];
        if (data.startingPort !== undefined)
            details.push(`Port: ${data.startingPort}`);
        if (data.buildName)
            details.push(`Build: ${data.buildName}`);
        if (data.installData)
            details.push(`Install: ${data.installData}`);
        if (data.status)
            details.push(`Status: ${data.status}`);
        details.push(`Services: ${data.services.length}`);
        this.tooltip = details.join("\n");
        this.contextValue = "instance";
    }
}
class ServiceItem extends vscode.TreeItem {
    constructor(data, parentInstanceName) {
        super(data.name?.trim() || data.type, vscode.TreeItemCollapsibleState.None);
        this.data = data;
        this.parentInstanceName = parentInstanceName;
        const descriptionParts = [];
        if (data.name)
            descriptionParts.push(data.type);
        if (data.port !== undefined)
            descriptionParts.push(`:${data.port}`);
        if (data.status)
            descriptionParts.push(data.status);
        if (data.buildName)
            descriptionParts.push(data.buildName);
        this.description = descriptionParts.join(" • ");
        const details = [];
        details.push(`Instance: ${parentInstanceName}`);
        details.push(`Type: ${data.type}`);
        if (data.name)
            details.push(`Name: ${data.name}`);
        if (data.port !== undefined)
            details.push(`Port: ${data.port}`);
        if (data.status)
            details.push(`Status: ${data.status}`);
        if (data.buildName)
            details.push(`Build: ${data.buildName}`);
        this.tooltip = details.join("\n");
        this.contextValue = "service";
        this.iconPath = new vscode.ThemeIcon("symbol-method");
    }
}
class InstancesProvider {
    constructor(instancesUri) {
        this.instancesUri = instancesUri;
        this._onDidChangeTreeData = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChangeTreeData.event;
        this.output = vscode.window.createOutputChannel("Instances");
        this.hasShownNoWorkspaceMessage = false;
    }
    refresh() {
        this._onDidChangeTreeData.fire();
    }
    getTreeItem(element) {
        return element;
    }
    async getChildren(element) {
        if (element instanceof ServiceItem) {
            return [];
        }
        if (element instanceof InstanceItem) {
            return element.data.services.map((service) => new ServiceItem(service, element.data.instanceName));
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
        }
        catch (err) {
            if (err.code === "FileNotFound") {
                this.output.appendLine("instances.yaml not found in the workspace root.");
                return [];
            }
            this.output.appendLine(`Failed to read instances.yaml: ${String(err)}`);
            return [];
        }
    }
    parseInstances(parsed) {
        return parsed.map((item) => this.parseInstance(item)).filter((item) => !!item);
    }
    parseInstance(item) {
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
                .filter((service) => !!service)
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
    parseService(item) {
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
    optionalString(value) {
        if (typeof value !== "string") {
            return undefined;
        }
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    parseNumber(value) {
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
    isRecord(value) {
        return !!value && typeof value === "object" && !Array.isArray(value);
    }
    async readInstancesYaml() {
        if (!this.instancesUri) {
            throw new Error("No workspace folder is open.");
        }
        const config = vscode.workspace.getConfiguration();
        const remoteHost = (config.get("instances.remoteHost") || "").trim();
        const remoteUser = (config.get("instances.remoteUser") || "").trim();
        const remoteKeyPath = (config.get("instances.remoteKeyPath") || "").trim();
        if (!remoteHost) {
            const data = await vscode.workspace.fs.readFile(this.instancesUri);
            return Buffer.from(data).toString("utf8");
        }
        if (!remoteUser || !remoteKeyPath) {
            throw new Error("Remote host set but remoteUser or remoteKeyPath is missing.");
        }
        const key = await fs.promises.readFile(remoteKeyPath, "utf8");
        const remotePath = `/home/${remoteUser}/instances.yaml`;
        return await new Promise((resolve, reject) => {
            const client = new ssh2_1.Client();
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
    async runAction(action, item) {
        if (!(item instanceof InstanceItem)) {
            return;
        }
        const instanceName = item.data.instanceName;
        const config = vscode.workspace.getConfiguration();
        const remoteHost = (config.get("instances.remoteHost") || "").trim();
        const remoteUser = (config.get("instances.remoteUser") || "").trim();
        const remoteKeyPath = (config.get("instances.remoteKeyPath") || "").trim();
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
    async runLocal(action, instanceName) {
        const workspace = vscode.workspace.workspaceFolders?.[0];
        const cwd = workspace?.uri.fsPath;
        const command = `${action} ${instanceName} ${action}`;
        await new Promise((resolve, reject) => {
            (0, child_process_1.exec)(command, (err, stdout, stderr) => {
                if (stdout)
                    this.output.appendLine(stdout.trim());
                if (stderr)
                    this.output.appendLine(stderr.trim());
                if (err) {
                    reject(err);
                    return;
                }
                resolve();
            });
        });
    }
    async runRemote(action, instanceName, remoteHost, remoteUser, remoteKeyPath) {
        const key = await fs.promises.readFile(remoteKeyPath, "utf8");
        const command = `${action} ${instanceName} ${action}`;
        await new Promise((resolve, reject) => {
            const client = new ssh2_1.Client();
            client.on("ready", () => {
                client.exec(command, (execErr, stream) => {
                    if (execErr || !stream) {
                        client.end();
                        reject(execErr ?? new Error("Failed to start remote command."));
                        return;
                    }
                    stream.on("close", (code) => {
                        client.end();
                        if (code && code !== 0) {
                            reject(new Error(`Remote command exited with code ${code}`));
                            return;
                        }
                        resolve();
                    })
                        .on("data", (data) => {
                        this.output.appendLine(data.toString("utf8").trim());
                    })
                        .stderr.on("data", (data) => {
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
function activate(context) {
    const workspace = vscode.workspace.workspaceFolders?.[0];
    const instancesUri = workspace ? vscode.Uri.joinPath(workspace.uri, "instances.yaml") : undefined;
    const provider = new InstancesProvider(instancesUri);
    context.subscriptions.push(vscode.window.registerTreeDataProvider("instancesView", provider), vscode.commands.registerCommand("instances.refresh", () => provider.refresh()), vscode.commands.registerCommand("instances.start", (item) => provider.runAction("start", item)), vscode.commands.registerCommand("instances.stop", (item) => provider.runAction("stop", item)), vscode.commands.registerCommand("instances.restart", (item) => provider.runAction("restart", item)), vscode.commands.registerCommand("instances.upgrade", (item) => provider.runAction("upgrade", item)));
    if (workspace) {
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(workspace, "instances.yaml"));
        watcher.onDidChange(() => provider.refresh());
        watcher.onDidCreate(() => provider.refresh());
        watcher.onDidDelete(() => provider.refresh());
        context.subscriptions.push(watcher);
    }
}
function deactivate() { }
//# sourceMappingURL=extension.js.map