export interface PhubFsDeps {
    exists?: (p: string) => boolean;
    readFile?: (p: string) => string;
    writeFile?: (path: string, data: string, options?: {
        encoding?: BufferEncoding;
        mode?: number;
        flag?: string;
    }) => void;
    mkdir?: (path: string, opts: {
        recursive: true;
        mode?: number;
    }) => void;
    removeFile?: (path: string) => void;
    removeDir?: (path: string) => void;
}
export interface FileBackup {
    existed: boolean;
    content?: string;
}
export declare function writePrivateFile(path: string, content: string, deps: PhubFsDeps): void;
export declare function acquirePhubLock(activeEnvPath: string, deps: PhubFsDeps): {
    ok: true;
    release: () => void;
} | {
    ok: false;
    error: string;
};
export declare function restoreFileBackup(path: string, backup: FileBackup, deps: PhubFsDeps): boolean;
export declare function writeAtomicPair(writes: readonly {
    path: string;
    content: string;
}[], deps: PhubFsDeps): {
    ok: true;
    backups: Map<string, FileBackup>;
} | {
    ok: false;
    error: string;
};
export declare function safePurgeDir(dir: string | undefined, removeDir: (p: string) => void): {
    purgedDir?: string;
    purgeWarning?: string;
};