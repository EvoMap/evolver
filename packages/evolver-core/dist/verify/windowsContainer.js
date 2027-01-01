// Windows x64/arm64 ABI. Keep the system DLLs alive with their Koffi function wrappers.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadReferenceFfi, loadReferenceSystemLibrary } from '../benchmark/referenceNativeRuntime.js';
function bindings() {
    const ffi = loadReferenceFfi();
    if (process.platform !== 'win32' || ffi.sizeof('void *') !== 8)
        throw new Error('windows_isolation_unsupported');
    const k = loadReferenceSystemLibrary('kernel32.dll');
    const directory = Buffer.alloc(65536);
    const length = k.func('uint32_t __stdcall GetSystemDirectoryW(_Out_ void *buffer, uint32_t size)')(directory, 32768);
    if (!length || length >= 32768)
        throw new Error('system_directory_unavailable');
    const system = directory.subarray(0, length * 2).toString('utf16le');
    const user = ffi.load(join(system, 'userenv.dll'));
    const security = ffi.load(join(system, 'advapi32.dll'));
    return {
        ffi, user, security, system,
        createProfile: user.func('int __stdcall CreateAppContainerProfile(str16 name, str16 display, str16 description, void *caps, uint32_t count, _Out_ void *sid)'),
        removeProfile: user.func('int __stdcall DeleteAppContainerProfile(str16 name)'),
        freeSid: security.func('void * __stdcall FreeSid(void *sid)'),
        descriptor: security.func('int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 sddl, uint32_t rev, _Out_ void *sd, void *size)'),
        mkdir: k.func('int __stdcall CreateDirectoryW(str16 path, void *security)'),
        free: k.func('void * __stdcall LocalFree(void *ptr)'),
        createJob: k.func('void * __stdcall CreateJobObjectW(void *security, str16 name)'),
        setJob: k.func('int __stdcall SetInformationJobObject(void *job, uint32_t cls, void *info, uint32_t size)'),
        queryJob: k.func('int __stdcall QueryInformationJobObject(void *job, uint32_t cls, _Out_ void *info, uint32_t size, void *written)'),
        terminate: k.func('int __stdcall TerminateJobObject(void *job, uint32_t code)'),
        pipe: k.func('int __stdcall CreatePipe(_Out_ void *read, _Out_ void *write, void *security, uint32_t size)'),
        handle: k.func('int __stdcall SetHandleInformation(void *handle, uint32_t mask, uint32_t flags)'),
        peek: k.func('int __stdcall PeekNamedPipe(void *handle, void *buffer, uint32_t size, void *read, _Out_ void *available, void *left)'),
        read: k.func('int __stdcall ReadFile(void *handle, _Out_ void *data, uint32_t size, _Out_ void *count, void *overlapped)'),
        create: k.func('int __stdcall CreateProcessW(str16 app, void *line, void *ps, void *ts, int inherit, uint32_t flags, void *env, str16 cwd, void *startup, _Out_ void *info)'),
        init: k.func('int __stdcall InitializeProcThreadAttributeList(void *list, uint32_t count, uint32_t flags, _Inout_ void *size)'),
        update: k.func('int __stdcall UpdateProcThreadAttribute(void *list, uint32_t flags, uintptr_t attr, void *value, uintptr_t size, void *prev, void *outSize)'),
        destroy: k.func('void __stdcall DeleteProcThreadAttributeList(void *list)'),
        wait: k.func('uint32_t __stdcall WaitForSingleObject(void *handle, uint32_t timeout)'),
        exitCode: k.func('int __stdcall GetExitCodeProcess(void *handle, _Out_ void *code)'),
        close: k.func('int __stdcall CloseHandle(void *handle)'),
        lastError: k.func('uint32_t __stdcall GetLastError()'),
    };
}
let cached;
function api() { return cached ??= bindings(); }
function check(ok) {
    if (!ok)
        throw new Error('windows_isolation_failed_' + api().lastError());
}
function pointers(...values) {
    const bytes = Buffer.alloc(8 * values.length);
    values.forEach((value, index) => bytes.writeBigUInt64LE(value, index * 8));
    return bytes;
}
function quote(value) {
    if (value.includes('\0'))
        throw new Error('invalid_argument');
    return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, '$1$1') + '"';
}
// One profile per run. No shared SID, loopback exemption, or network capabilities.
export function containerIdentity() {
    const a = api(), output = Buffer.alloc(8);
    const name = 'evolver.validation.' + randomUUID();
    check(a.createProfile(name, name, name, null, 0, output) === 0);
    const dispose = () => check(a.removeProfile(name) === 0);
    const address = output.readBigUInt64LE();
    try {
        const sid = Buffer.from(new Uint8Array(a.ffi.view(address, 40)));
        check(sid[0] === 1 && sid[1] === 8 && sid[7] === 15 && sid.readUInt32LE(8) === 2);
        const principal = 'S-1-15-' + Array.from({ length: 8 }, (_, i) => sid.readUInt32LE(8 + i * 4)).join('-');
        return {
            name, sid, system: a.system, dispose,
            directory(path, writable) {
                // Bun opens inputs with FILE_WRITE_ATTRIBUTES. Allow that bit only on its throwaway
                // copies. Neither FILE_WRITE_DATA, append, delete, nor child creation is granted there.
                const read = process.versions['bun'] ? '0x1201a9' : 'FRFX';
                const sddl = 'D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;OW)(A;OICI;' + (writable ? '0x1301bf' : read)
                    + ';;;' + principal + ')' + (writable || process.versions['bun'] ? 'S:(ML;OICI;NW;;;LW)' : '');
                const sd = Buffer.alloc(8);
                check(a.descriptor(sddl, 1, sd, null));
                try {
                    check(a.mkdir(path, pointers(24n, sd.readBigUInt64LE(), 0n)));
                }
                finally {
                    check(!a.free(sd.readBigUInt64LE()));
                }
            },
        };
    }
    catch (error) {
        dispose();
        throw error;
    }
    finally {
        check(!a.freeSid(address));
    }
}
function processReader(child, output) {
    const a = api();
    const data = Buffer.alloc(65536), count = Buffer.alloc(4);
    const chunks = [];
    let captured = 0;
    function poll(wait) {
        const status = a.wait(child, wait);
        check(status === 0 || status === 258);
        // Bound both work per tick and retained output. Descendants cannot keep the pipe open indefinitely.
        for (let i = 0; i < 8; i++) {
            check(a.peek(output, null, 0, null, count, null));
            const available = count.readUInt32LE();
            if (!available)
                break;
            check(a.read(output, data, Math.min(data.length, available), count, null));
            const retained = Math.min(16384 - captured, count.readUInt32LE());
            if (retained)
                chunks.push(Buffer.from(data.subarray(0, retained)));
            captured += retained;
        }
        if (status !== 0)
            return undefined;
        check(a.exitCode(child, count));
        return { exitCode: count.readUInt32LE(), stdout: Buffer.concat(chunks).toString('utf8').slice(0, 4000) };
    }
    return poll;
}
// Job + AppContainer + explicit handle list are installed by CreateProcess itself, before any user code.
function spawnBound(input, job, stdin, writer) {
    const a = api();
    const attrs = [
        [0x20002, pointers(stdin, writer)], // HANDLE_LIST
        [0x20009, pointers(a.ffi.address(input.sid), 0n, 0n)], // SECURITY_CAPABILITIES, no capabilities
        [0x2000d, pointers(job)], // JOB_LIST
    ];
    const size = Buffer.alloc(8);
    a.init(null, attrs.length, 0, size);
    const bytes = Number(size.readBigUInt64LE());
    check(bytes > 0 && bytes < 65536);
    const list = Buffer.alloc(bytes);
    check(a.init(list, attrs.length, 0, size));
    try {
        for (const [key, value] of attrs)
            check(a.update(list, 0, key, value, value.length, null, null));
        const startup = Buffer.alloc(112);
        startup.writeUInt32LE(startup.length, 0);
        startup.writeUInt32LE(0x100, 60); // STARTF_USESTDHANDLES
        pointers(stdin, writer, writer, a.ffi.address(list)).copy(startup, 80);
        const line = Buffer.from([input.app, ...input.args].map(quote).join(' ') + '\0', 'utf16le');
        const env = Buffer.from(Object.keys(input.env).sort().map(key => key + '=' + input.env[key]).join('\0') + '\0\0', 'utf16le');
        const pi = Buffer.alloc(24);
        check(a.create(input.app, line, null, null, 1, 0x08080400, env, input.cwd, startup, pi));
        return { child: pi.readBigUInt64LE(), thread: pi.readBigUInt64LE(8) };
    }
    finally {
        a.destroy(list);
    }
}
export function launchContainer(input) {
    const a = api(), owned = new Set();
    function own(handle) {
        check(handle);
        owned.add(handle);
        return handle;
    }
    function close(handle) { if (owned.delete(handle))
        check(a.close(handle)); }
    function pipe() {
        const read = Buffer.alloc(8), write = Buffer.alloc(8);
        check(a.pipe(read, write, pointers(24n, 0n, 1n), 65536));
        return [own(read.readBigUInt64LE()), own(write.readBigUInt64LE())];
    }
    let job;
    function dispose() {
        let clean = true;
        if (job && owned.has(job)) {
            try {
                check(a.terminate(job, 137));
                const info = Buffer.alloc(48), deadline = performance.now() + 3000;
                for (;;) {
                    check(a.queryJob(job, 1, info, info.length, null));
                    if (info.readUInt32LE(40) === 0)
                        break;
                    check(performance.now() < deadline);
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
                }
            }
            catch {
                clean = false;
            }
        }
        for (const handle of owned) {
            try {
                close(handle);
            }
            catch {
                clean = false;
            }
        }
        if (!clean)
            throw new Error('windows_job_cleanup_failed');
    }
    try {
        job = own(a.createJob(null, null));
        const limits = Buffer.alloc(144);
        limits.writeUInt32LE(0x2000 | 0x200 | 8, 16); // kill on close, aggregate commit, active processes
        limits.writeUInt32LE(input.budget.processes, 40);
        limits.writeBigUInt64LE(BigInt(input.budget.memoryBytes), 120);
        check(a.setJob(job, 9, limits, limits.length));
        const cpu = Buffer.alloc(8);
        cpu.writeUInt32LE(1 | 4, 0); // ENABLE | HARD_CAP
        cpu.writeUInt32LE(5000, 4);
        check(a.setJob(job, 15, cpu, cpu.length));
        const [stdin, inputWriter] = pipe(), [output, writer] = pipe();
        close(inputWriter);
        check(a.handle(output, 1, 0));
        const handles = spawnBound(input, job, stdin, writer);
        const child = own(handles.child);
        close(own(handles.thread));
        close(stdin); // Keep our writer until disposal so PeekNamedPipe never races a broken pipe.
        const poll = processReader(child, output);
        return { poll, dispose };
    }
    catch (error) {
        dispose();
        throw error;
    }
}