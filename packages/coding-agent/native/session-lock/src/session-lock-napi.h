// N-API surface for the session lock. Resolved from the host process at load
// time, so the addon links against libc only and loads in Node and Bun.
#ifndef SESSION_LOCK_NAPI_H
#define SESSION_LOCK_NAPI_H

#include <stddef.h>
#include <stdint.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#define SL_CALL __cdecl
#define SL_EXPORT __declspec(dllexport)
#else
#include <dlfcn.h>
#define SL_CALL
#define SL_EXPORT __attribute__((visibility("default")))
#endif

typedef struct napi_env_s *napi_env;
typedef struct napi_value_s *napi_value;
typedef struct napi_callback_info_s *napi_callback_info;
typedef napi_value(SL_CALL *napi_callback)(napi_env, napi_callback_info);
typedef void(SL_CALL *napi_finalize)(napi_env, void *, void *);

#define NAPI_AUTO_LENGTH ((size_t)-1)

typedef int(SL_CALL *sl_create_function)(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
typedef int(SL_CALL *sl_set_named)(napi_env, napi_value, const char *, napi_value);
typedef int(SL_CALL *sl_create_string)(napi_env, const char *, size_t, napi_value *);
typedef int(SL_CALL *sl_get_string)(napi_env, napi_value, char *, size_t, size_t *);
typedef int(SL_CALL *sl_create_int64)(napi_env, int64_t, napi_value *);
typedef int(SL_CALL *sl_create_object)(napi_env, napi_value *);
typedef int(SL_CALL *sl_get_boolean)(napi_env, int, napi_value *);
typedef int(SL_CALL *sl_create_external)(napi_env, void *, napi_finalize, void *, napi_value *);
typedef int(SL_CALL *sl_get_external)(napi_env, napi_value, void **);
typedef int(SL_CALL *sl_throw_error)(napi_env, const char *, const char *);
typedef int(SL_CALL *sl_get_cb_info)(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
typedef int(SL_CALL *sl_get_undefined)(napi_env, napi_value *);

static sl_create_function sl_create_function_fn;
static sl_set_named sl_set_named_fn;
static sl_create_string sl_create_string_fn;
static sl_get_string sl_get_string_fn;
static sl_create_int64 sl_create_int64_fn;
static sl_create_object sl_create_object_fn;
static sl_get_boolean sl_get_boolean_fn;
static sl_create_external sl_create_external_fn;
static sl_get_external sl_get_external_fn;
static sl_throw_error sl_throw_error_fn;
static sl_get_cb_info sl_get_cb_info_fn;
static sl_get_undefined sl_get_undefined_fn;

static void *sl_symbol(const char *name) {
#ifdef _WIN32
	HMODULE module = GetModuleHandleA(NULL);
	void *proc = module ? (void *)GetProcAddress(module, name) : NULL;
	if (proc) return proc;
	module = GetModuleHandleA("node.dll");
	return module ? (void *)GetProcAddress(module, name) : NULL;
#else
	return dlsym(RTLD_DEFAULT, name);
#endif
}

static void sl_load_symbols(void) {
	sl_create_function_fn = (sl_create_function)sl_symbol("napi_create_function");
	sl_set_named_fn = (sl_set_named)sl_symbol("napi_set_named_property");
	sl_create_string_fn = (sl_create_string)sl_symbol("napi_create_string_utf8");
	sl_get_string_fn = (sl_get_string)sl_symbol("napi_get_value_string_utf8");
	sl_create_int64_fn = (sl_create_int64)sl_symbol("napi_create_int64");
	sl_create_object_fn = (sl_create_object)sl_symbol("napi_create_object");
	sl_get_boolean_fn = (sl_get_boolean)sl_symbol("napi_get_boolean");
	sl_create_external_fn = (sl_create_external)sl_symbol("napi_create_external");
	sl_get_external_fn = (sl_get_external)sl_symbol("napi_get_value_external");
	sl_throw_error_fn = (sl_throw_error)sl_symbol("napi_throw_error");
	sl_get_cb_info_fn = (sl_get_cb_info)sl_symbol("napi_get_cb_info");
	sl_get_undefined_fn = (sl_get_undefined)sl_symbol("napi_get_undefined");
}

#endif
