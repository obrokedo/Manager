declare module "js-yaml" {
  export interface LoadOptions {
    filename?: string;
    schema?: unknown;
    json?: boolean;
    onWarning?: (error: Error) => void;
  }

  export function load(str: string, options?: LoadOptions): unknown;
  export function loadAll(str: string, iterator?: (doc: unknown) => void, options?: LoadOptions): unknown[];
}
