// Native Windows `node.exe` launcher for Pi's embedded Bun fallback.
// Consumes sibling UTF-8 files written by Pi:
//   pi-node-target.txt   absolute path of the Pi executable
//   pi-node-preload.txt  Bun preload specifier that clears BUN_BE_BUN
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>

#define HELPER_PATH_CAPACITY 32768
#define MAX_CONFIG_BYTES 131072

static void print_error(const char *message) {
	fprintf(stderr, "pi extension node fallback: %s\n", message);
}

static WCHAR *read_utf8_config(const WCHAR *path) {
	HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
	if (file == INVALID_HANDLE_VALUE) return NULL;

	LARGE_INTEGER size;
	if (!GetFileSizeEx(file, &size) || size.QuadPart <= 0 || size.QuadPart > MAX_CONFIG_BYTES) {
		CloseHandle(file);
		return NULL;
	}

	const size_t byte_count = (size_t)size.QuadPart;
	char *bytes = malloc(byte_count + 1);
	if (!bytes) {
		CloseHandle(file);
		return NULL;
	}
	size_t received = 0;
	while (received < byte_count) {
		DWORD count = 0;
		if (!ReadFile(file, bytes + received, (DWORD)(byte_count - received), &count, NULL) || count == 0) {
			free(bytes);
			CloseHandle(file);
			return NULL;
		}
		received += count;
	}
	CloseHandle(file);

	size_t length = byte_count;
	while (length > 0 && (bytes[length - 1] == '\r' || bytes[length - 1] == '\n')) length--;
	bytes[length] = '\0';
	const int wide_length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes, (int)length, NULL, 0);
	if (wide_length <= 0) {
		free(bytes);
		return NULL;
	}
	WCHAR *result = malloc(((size_t)wide_length + 1) * sizeof(WCHAR));
	if (!result) {
		free(bytes);
		return NULL;
	}
	if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, bytes, (int)length, result, wide_length) != wide_length) {
		free(bytes);
		free(result);
		return NULL;
	}
	result[wide_length] = L'\0';
	free(bytes);
	if (wcslen(result) != (size_t)wide_length) {
		free(result);
		return NULL;
	}
	return result;
}

static void replace_file_name(WCHAR *path, const WCHAR *name) {
	WCHAR *separator = wcsrchr(path, L'\\');
	if (!separator) separator = wcsrchr(path, L'/');
	if (!separator) {
		path[0] = L'\0';
		return;
	}
	const size_t prefix_length = (size_t)(separator + 1 - path);
	if (prefix_length + wcslen(name) + 1 > HELPER_PATH_CAPACITY) {
		path[0] = L'\0';
		return;
	}
	wcscpy(separator + 1, name);
}

static void set_shim_dir_env(void) {
	WCHAR path[HELPER_PATH_CAPACITY];
	const DWORD length = GetModuleFileNameW(NULL, path, HELPER_PATH_CAPACITY);
	if (length == 0 || length >= HELPER_PATH_CAPACITY) return;
	WCHAR *slash = wcsrchr(path, L'\\');
	if (!slash) slash = wcsrchr(path, L'/');
	if (!slash || slash == path) return;
	*slash = L'\0';
	SetEnvironmentVariableW(L"PI_EXTENSION_NODE_TOOLCHAIN_SHIM_DIR", path);
}

static WCHAR *sibling_config_path(const WCHAR *file_name) {
	WCHAR *path = malloc(HELPER_PATH_CAPACITY * sizeof(WCHAR));
	if (!path) return NULL;
	const DWORD length = GetModuleFileNameW(NULL, path, HELPER_PATH_CAPACITY);
	if (length == 0 || length >= HELPER_PATH_CAPACITY) {
		free(path);
		return NULL;
	}
	replace_file_name(path, file_name);
	return path;
}

static WCHAR *arguments_after_launcher(void) {
	WCHAR *cursor = GetCommandLineW();
	while (*cursor == L' ' || *cursor == L'\t') cursor++;
	if (*cursor == L'"') {
		cursor++;
		while (*cursor && *cursor != L'"') cursor++;
		if (*cursor == L'"') cursor++;
	} else {
		while (*cursor && *cursor != L' ' && *cursor != L'\t') cursor++;
	}
	return cursor;
}

static int is_node_version_request(const WCHAR *tail) {
	const WCHAR *cursor = tail;
	while (*cursor == L' ' || *cursor == L'\t') cursor++;
	if (wcsncmp(cursor, L"--version", 9) == 0 && (cursor[9] == L'\0' || cursor[9] == L' ' || cursor[9] == L'\t'))
		return 1;
	if (wcsncmp(cursor, L"-v", 2) == 0 && (cursor[2] == L'\0' || cursor[2] == L' ' || cursor[2] == L'\t')) return 1;
	return 0;
}

static int tail_starts_with_bun_x(const WCHAR *tail) {
	const WCHAR *cursor = tail;
	while (*cursor == L' ' || *cursor == L'\t') cursor++;
	if (cursor[0] != L'x') return 0;
	return cursor[1] == L'\0' || cursor[1] == L' ' || cursor[1] == L'\t';
}

static int env_is_auto(void) {
	WCHAR value[16];
	DWORD count = GetEnvironmentVariableW(L"PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE", value, 16);
	/* An unset or empty mode means auto, as in the POSIX shims (${PI_EXTENSION_NODE_TOOLCHAIN_EFFECTIVE:-auto}). */
	if (count == 0) return 1;
	return count == 4 && wcscmp(value, L"auto") == 0;
}

static WCHAR *make_child_command_line(const WCHAR *target, const WCHAR *preload, const WCHAR *supervisor, const WCHAR *tail) {
	const int version = is_node_version_request(tail);
	const int wrap_auto = !version && supervisor && env_is_auto() && wcsstr(tail, L"auto-supervisor.mjs") == NULL;
	const WCHAR *effective_tail = version ? L" -p process.version" : tail;
	const size_t length = wcslen(target) + wcslen(preload) + (supervisor ? wcslen(supervisor) : 0) + wcslen(effective_tail) + 64;
	WCHAR *command_line = malloc(length * sizeof(WCHAR));
	if (!command_line) return NULL;
	if (wrap_auto) {
		swprintf(command_line, length, L"\"%ls\" --preload \"%ls\" \"%ls\" node%ls", target, preload, supervisor, effective_tail);
	} else if (tail_starts_with_bun_x(effective_tail)) {
		/* --preload makes Bun 1.4.5 treat the next token as a script, so x must be the first argument. */
		swprintf(command_line, length, L"\"%ls\"%ls", target, effective_tail);
	} else {
		swprintf(command_line, length, L"\"%ls\" --preload \"%ls\"%ls", target, preload, effective_tail);
	}
	return command_line;
}

static void terminate_process_and_wait(HANDLE process) {
	TerminateProcess(process, 1);
	WaitForSingleObject(process, INFINITE);
}

static HANDLE create_supervision_job(void) {
	HANDLE job = CreateJobObjectW(NULL, NULL);
	if (!job) return NULL;

	JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
	ZeroMemory(&limits, sizeof(limits));
	limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
	if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
		CloseHandle(job);
		return NULL;
	}
	return job;
}

int main(void) {
	WCHAR *target_path = sibling_config_path(L"pi-node-target.txt");
	WCHAR *preload_path = sibling_config_path(L"pi-node-preload.txt");
	WCHAR *target = target_path ? read_utf8_config(target_path) : NULL;
	WCHAR *preload = preload_path ? read_utf8_config(preload_path) : NULL;
	if (!target || !preload) {
		print_error("launcher configuration is missing or invalid");
		free(target_path);
		free(preload_path);
		free(target);
		free(preload);
		return 1;
	}

	WCHAR *supervisor = sibling_config_path(L"auto-supervisor.mjs");
	WCHAR *command_line = make_child_command_line(target, preload, supervisor, arguments_after_launcher());
	SetEnvironmentVariableW(L"PI_EXTENSION_NODE_PRELOAD", preload);
	set_shim_dir_env();
	HANDLE job = create_supervision_job();
	if (!command_line || !job) {
		print_error("launcher initialization failed");
		free(target_path);
		free(preload_path);
		free(target);
		free(preload);
		free(supervisor);
		free(command_line);
		if (job) CloseHandle(job);
		return 1;
	}

	if (!SetEnvironmentVariableW(L"BUN_BE_BUN", L"1") || !SetEnvironmentVariableW(L"PI_EXTENSION_NODE_SHIM", L"1")) {
		print_error("could not prepare the embedded Bun child environment");
		free(target_path);
		free(preload_path);
		free(target);
		free(preload);
		free(supervisor);
		free(command_line);
		CloseHandle(job);
		return 1;
	}

	STARTUPINFOW parent_startup_info;
	GetStartupInfoW(&parent_startup_info);
	STARTUPINFOW startup_info;
	ZeroMemory(&startup_info, sizeof(startup_info));
	startup_info.cb = sizeof(startup_info);
	if (parent_startup_info.dwFlags & STARTF_USESTDHANDLES) {
		startup_info.dwFlags |= STARTF_USESTDHANDLES;
		startup_info.hStdInput = parent_startup_info.hStdInput;
		startup_info.hStdOutput = parent_startup_info.hStdOutput;
		startup_info.hStdError = parent_startup_info.hStdError;
	} else {
		/*
		 * cmd.exe (npm.cmd, npx.cmd, corepack.cmd) starts this helper without STARTF_USESTDHANDLES; the handles
		 * arrive through implicit inheritance. CREATE_NO_WINDOW below gives the child its own hidden console, so
		 * implicit inheritance would bind its output to that console and drop it. Pass the inherited handles on.
		 */
		const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
		const HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
		const HANDLE error = GetStdHandle(STD_ERROR_HANDLE);
		if ((output && output != INVALID_HANDLE_VALUE) || (error && error != INVALID_HANDLE_VALUE)) {
			startup_info.dwFlags |= STARTF_USESTDHANDLES;
			startup_info.hStdInput = input == INVALID_HANDLE_VALUE ? NULL : input;
			startup_info.hStdOutput = output == INVALID_HANDLE_VALUE ? NULL : output;
			startup_info.hStdError = error == INVALID_HANDLE_VALUE ? NULL : error;
		}
	}
	if (parent_startup_info.dwFlags & STARTF_USESHOWWINDOW) {
		startup_info.dwFlags |= STARTF_USESHOWWINDOW;
		startup_info.wShowWindow = parent_startup_info.wShowWindow;
	}
	PROCESS_INFORMATION process_info;
	ZeroMemory(&process_info, sizeof(process_info));
	DWORD creation_flags = CREATE_SUSPENDED;
	if (!GetConsoleWindow()) creation_flags |= CREATE_NO_WINDOW;
	if (!CreateProcessW(target, command_line, NULL, NULL, TRUE, creation_flags, NULL, NULL, &startup_info, &process_info)) {
		print_error("could not start Pi's embedded Bun");
		free(target_path);
		free(preload_path);
		free(target);
		free(preload);
		free(supervisor);
		free(command_line);
		CloseHandle(job);
		return 1;
	}

	DWORD exit_code = 1;
	if (!AssignProcessToJobObject(job, process_info.hProcess)) {
		print_error("could not supervise the embedded Bun process");
		terminate_process_and_wait(process_info.hProcess);
	} else if (ResumeThread(process_info.hThread) == (DWORD)-1) {
		print_error("could not resume the embedded Bun process");
		terminate_process_and_wait(process_info.hProcess);
	} else if (WaitForSingleObject(process_info.hProcess, INFINITE) == WAIT_OBJECT_0) {
		DWORD child_exit_code = 0;
		if (GetExitCodeProcess(process_info.hProcess, &child_exit_code)) exit_code = child_exit_code;
	} else {
		print_error("could not wait for the embedded Bun process");
		terminate_process_and_wait(process_info.hProcess);
	}

	if (process_info.hThread) CloseHandle(process_info.hThread);
	if (process_info.hProcess) CloseHandle(process_info.hProcess);
	CloseHandle(job);
	free(target_path);
	free(preload_path);
	free(target);
	free(preload);
	free(supervisor);
	free(command_line);
	return (int)exit_code;
}
