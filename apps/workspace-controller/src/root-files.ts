/** Owner and mode for what the controller writes into a workspace as root. */
export const ROOT_DIR = { uid: 0, gid: 0, mode: "0755", type: "directory" } as const;
export const ROOT_FILE = { uid: 0, gid: 0, mode: "0644" } as const;
