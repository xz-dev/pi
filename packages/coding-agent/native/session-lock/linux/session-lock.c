// Linux session-lock binding (task 3.1). Non-blocking exclusive flock on an
// independent lock file, plus account-home and file-identity queries. No GUI,
// no clipboard, no X11.

#include <errno.h>
#include <fcntl.h>
#include <pwd.h>
#include <stdlib.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

#include "session-lock-napi.h"

typedef struct {
	int fd;
} LockHandle;

static void lock_finalize(napi_env env, void *data, void *hint) {
	(void)env;
	(void)hint;
	LockHandle *handle = data;
	if (handle && handle->fd >= 0) close(handle->fd);
	free(handle);
}

static int read_path(napi_env env, napi_callback_info info, char *path, size_t size) {
	size_t argc = 1;
	napi_value argv;
	sl_get_cb_info_fn(env, info, &argc, &argv, NULL, NULL);
	size_t length = 0;
	return sl_get_string_fn(env, argv, path, size, &length);
}

static napi_value account_home(napi_env env, napi_callback_info info) {
	(void)info;
	struct passwd pwd;
	struct passwd *result = NULL;
	char buffer[16384];
	if (getpwuid_r(geteuid(), &pwd, buffer, sizeof(buffer), &result) != 0 || result == NULL) {
		sl_throw_error_fn(env, NULL, "getpwuid_r failed");
		return NULL;
	}
	napi_value value;
	sl_create_string_fn(env, result->pw_dir, NAPI_AUTO_LENGTH, &value);
	return value;
}

static napi_value file_identity(napi_env env, napi_callback_info info) {
	char path[4096];
	if (read_path(env, info, path, sizeof(path)) != 0) return NULL;
	struct stat st;
	if (stat(path, &st) != 0) {
		sl_throw_error_fn(env, NULL, "stat failed");
		return NULL;
	}
	napi_value result;
	napi_value dev;
	napi_value ino;
	sl_create_object_fn(env, &result);
	sl_create_int64_fn(env, (int64_t)st.st_dev, &dev);
	sl_create_int64_fn(env, (int64_t)st.st_ino, &ino);
	sl_set_named_fn(env, result, "dev", dev);
	sl_set_named_fn(env, result, "ino", ino);
	return result;
}

static napi_value try_lock(napi_env env, napi_callback_info info) {
	char path[4096];
	if (read_path(env, info, path, sizeof(path)) != 0) return NULL;
	int fd = open(path, O_RDWR | O_CREAT, 0600);
	if (fd < 0) {
		sl_throw_error_fn(env, NULL, "open failed");
		return NULL;
	}
	napi_value result;
	sl_create_object_fn(env, &result);
	if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
		int err = errno;
		close(fd);
		napi_value busy;
		sl_get_boolean_fn(env, err == EWOULDBLOCK || err == EAGAIN, &busy);
		sl_set_named_fn(env, result, "busy", busy);
		return result;
	}
	LockHandle *handle = calloc(1, sizeof(*handle));
	handle->fd = fd;
	napi_value external;
	sl_create_external_fn(env, handle, lock_finalize, NULL, &external);
	napi_value busy;
	sl_get_boolean_fn(env, 0, &busy);
	sl_set_named_fn(env, result, "busy", busy);
	sl_set_named_fn(env, result, "handle", external);
	return result;
}

static napi_value unlock(napi_env env, napi_callback_info info) {
	size_t argc = 1;
	napi_value argv;
	sl_get_cb_info_fn(env, info, &argc, &argv, NULL, NULL);
	LockHandle *handle = NULL;
	sl_get_external_fn(env, argv, (void **)&handle);
	if (handle && handle->fd >= 0) {
		flock(handle->fd, LOCK_UN);
		close(handle->fd);
		handle->fd = -1;
	}
	napi_value undefined;
	sl_get_undefined_fn(env, &undefined);
	return undefined;
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
	sl_load_symbols();
	napi_value fn;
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
