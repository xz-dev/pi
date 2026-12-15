// Session lock for every release target. One non-blocking exclusive OS lock,
// released when the holder exits: flock on POSIX, LockFileEx on Windows.
// Also reports the account home (not HOME or cwd) and the file's device and inode.

#include <stdlib.h>
#include <string.h>

#include "session-lock-napi.h"

#ifdef _WIN32
#include <userenv.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

typedef struct {
#ifdef _WIN32
	HANDLE handle;
#else
	int fd;
#endif
} LockHandle;

static void lock_finalize(napi_env env, void *data, void *hint) {
	(void)env;
	(void)hint;
	LockHandle *handle = data;
	if (!handle) return;
#ifdef _WIN32
	if (handle->handle != INVALID_HANDLE_VALUE) CloseHandle(handle->handle);
#else
	if (handle->fd >= 0) close(handle->fd);
#endif
	free(handle);
}

#ifdef _WIN32
static int read_wide(napi_env env, napi_callback_info info, wchar_t *wide, int wide_count) {
	size_t argc = 1;
	napi_value argv;
	char path[4096];
	size_t length = 0;
	sl_get_cb_info_fn(env, info, &argc, &argv, NULL, NULL);
	if (sl_get_string_fn(env, argv, path, sizeof(path), &length) != 0) return -1;
	if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wide, wide_count) == 0) {
		sl_throw_error_fn(env, NULL, "path conversion failed");
		return -1;
	}
	return 0;
}
#else
static int read_path(napi_env env, napi_callback_info info, char *path, size_t size) {
	size_t argc = 1;
	napi_value argv;
	size_t length = 0;
	sl_get_cb_info_fn(env, info, &argc, &argv, NULL, NULL);
	return sl_get_string_fn(env, argv, path, size, &length);
}
#endif

static napi_value account_home(napi_env env, napi_callback_info info) {
	(void)info;
#ifdef _WIN32
	HANDLE token = NULL;
	wchar_t wide[32768];
	DWORD chars = (DWORD)(sizeof(wide) / sizeof(wide[0]));
	char utf8[32768];
	int bytes;
	napi_value value;
	if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
		sl_throw_error_fn(env, NULL, "OpenProcessToken failed");
		return NULL;
	}
	if (!GetUserProfileDirectoryW(token, wide, &chars)) {
		CloseHandle(token);
		sl_throw_error_fn(env, NULL, "GetUserProfileDirectoryW failed");
		return NULL;
	}
	CloseHandle(token);
	bytes = WideCharToMultiByte(CP_UTF8, 0, wide, -1, utf8, (int)sizeof(utf8), NULL, NULL);
	if (bytes <= 0) {
		sl_throw_error_fn(env, NULL, "profile conversion failed");
		return NULL;
	}
	sl_create_string_fn(env, utf8, NAPI_AUTO_LENGTH, &value);
	return value;
#else
	struct passwd pwd;
	struct passwd *result = NULL;
	char buffer[16384];
	napi_value value;
	if (getpwuid_r(geteuid(), &pwd, buffer, sizeof(buffer), &result) != 0 || result == NULL || result->pw_dir == NULL) {
		sl_throw_error_fn(env, NULL, "getpwuid_r failed");
		return NULL;
	}
	sl_create_string_fn(env, result->pw_dir, NAPI_AUTO_LENGTH, &value);
	return value;
#endif
}

static napi_value file_identity(napi_env env, napi_callback_info info) {
	napi_value result;
	napi_value dev;
	napi_value ino;
#ifdef _WIN32
	wchar_t path[4096];
	HANDLE file;
	BY_HANDLE_FILE_INFORMATION info_block;
	unsigned long long index;
	if (read_wide(env, info, path, 4096) != 0) return NULL;
	file = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
	if (file == INVALID_HANDLE_VALUE) {
		sl_throw_error_fn(env, NULL, "CreateFileW failed");
		return NULL;
	}
	if (!GetFileInformationByHandle(file, &info_block)) {
		CloseHandle(file);
		sl_throw_error_fn(env, NULL, "GetFileInformationByHandle failed");
		return NULL;
	}
	CloseHandle(file);
	index = ((unsigned long long)info_block.nFileIndexHigh << 32) | info_block.nFileIndexLow;
	sl_create_object_fn(env, &result);
	sl_create_int64_fn(env, (int64_t)info_block.dwVolumeSerialNumber, &dev);
	sl_create_int64_fn(env, (int64_t)index, &ino);
#else
	char path[4096];
	struct stat st;
	if (read_path(env, info, path, sizeof(path)) != 0) return NULL;
	if (stat(path, &st) != 0) {
		sl_throw_error_fn(env, NULL, "stat failed");
		return NULL;
	}
	sl_create_object_fn(env, &result);
	sl_create_int64_fn(env, (int64_t)st.st_dev, &dev);
	sl_create_int64_fn(env, (int64_t)st.st_ino, &ino);
#endif
	sl_set_named_fn(env, result, "dev", dev);
	sl_set_named_fn(env, result, "ino", ino);
	return result;
}

static napi_value try_lock(napi_env env, napi_callback_info info) {
	napi_value result;
	napi_value busy;
	LockHandle *handle;
	napi_value external;
	sl_create_object_fn(env, &result);
#ifdef _WIN32
	wchar_t path[4096];
	HANDLE file;
	OVERLAPPED overlapped;
	DWORD error;
	if (read_wide(env, info, path, 4096) != 0) return NULL;
	file = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
	if (file == INVALID_HANDLE_VALUE) {
		sl_throw_error_fn(env, NULL, "CreateFileW failed");
		return NULL;
	}
	memset(&overlapped, 0, sizeof(overlapped));
	if (!LockFileEx(file, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, MAXDWORD, MAXDWORD, &overlapped)) {
		error = GetLastError();
		CloseHandle(file);
		if (error != ERROR_LOCK_VIOLATION) {
			sl_throw_error_fn(env, NULL, "LockFileEx failed");
			return NULL;
		}
		sl_get_boolean_fn(env, 1, &busy);
		sl_set_named_fn(env, result, "busy", busy);
		return result;
	}
	handle = calloc(1, sizeof(*handle));
	handle->handle = file;
#else
	char path[4096];
	int fd;
	int err;
	if (read_path(env, info, path, sizeof(path)) != 0) return NULL;
	fd = open(path, O_RDWR | O_CREAT, 0600);
	if (fd < 0) {
		sl_throw_error_fn(env, NULL, "open failed");
		return NULL;
	}
	if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
		err = errno;
		close(fd);
		if (err != EWOULDBLOCK && err != EAGAIN) {
			sl_throw_error_fn(env, NULL, "flock failed");
			return NULL;
		}
		sl_get_boolean_fn(env, 1, &busy);
		sl_set_named_fn(env, result, "busy", busy);
		return result;
	}
	handle = calloc(1, sizeof(*handle));
	handle->fd = fd;
#endif
	sl_create_external_fn(env, handle, lock_finalize, NULL, &external);
	sl_get_boolean_fn(env, 0, &busy);
	sl_set_named_fn(env, result, "busy", busy);
	sl_set_named_fn(env, result, "handle", external);
	return result;
}

static napi_value unlock(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv;
	LockHandle *handle = NULL;
	napi_value undefined;
	sl_get_cb_info_fn(env, info, &argc, &argv, NULL, NULL);
	sl_get_external_fn(env, argv, (void **)&handle);
#ifdef _WIN32
	if (handle && handle->handle != INVALID_HANDLE_VALUE) {
		OVERLAPPED overlapped;
		memset(&overlapped, 0, sizeof(overlapped));
		UnlockFileEx(handle->handle, 0, MAXDWORD, MAXDWORD, &overlapped);
		CloseHandle(handle->handle);
		handle->handle = INVALID_HANDLE_VALUE;
	}
#else
	if (handle && handle->fd >= 0) {
		flock(handle->fd, LOCK_UN);
		close(handle->fd);
		handle->fd = -1;
	}
#endif
	sl_get_undefined_fn(env, &undefined);
	return undefined;
}

SL_EXPORT napi_value SL_CALL napi_register_module_v1(napi_env env, napi_value exports) {
	napi_value fn;
	sl_load_symbols();
	sl_create_function_fn(env, "accountHome", NAPI_AUTO_LENGTH, account_home, NULL, &fn);
	sl_set_named_fn(env, exports, "accountHome", fn);
	sl_create_function_fn(env, "fileIdentity", NAPI_AUTO_LENGTH, file_identity, NULL, &fn);
	sl_set_named_fn(env, exports, "fileIdentity", fn);
	sl_create_function_fn(env, "tryLock", NAPI_AUTO_LENGTH, try_lock, NULL, &fn);
	sl_set_named_fn(env, exports, "tryLock", fn);
	sl_create_function_fn(env, "unlock", NAPI_AUTO_LENGTH, unlock, NULL, &fn);
	sl_set_named_fn(env, exports, "unlock", fn);
	return exports;
}
