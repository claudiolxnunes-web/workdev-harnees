/* landlock-run: sandbox de execução do WorkDev Harness (Landlock, sem root).
 *
 * Uso:
 *   landlock-run -c "<comando>"                (modo shell; raiz em WORKDEV_SANDBOX_ROOT)
 *   landlock-run --root <dir> -- <cmd> [args]  (modo exec direto)
 *
 * Isola o processo: escrita apenas dentro da raiz do projeto; sistema em
 * leitura+execução; nada de $HOME real, .home ou SSH. Ambiente reconstruído do
 * zero (allowlist). Rede não é restringida.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#ifndef LANDLOCK_ACCESS_FS_REFER
#define LANDLOCK_ACCESS_FS_REFER (1ULL << 13)
#endif
#ifndef LANDLOCK_ACCESS_FS_TRUNCATE
#define LANDLOCK_ACCESS_FS_TRUNCATE (1ULL << 14)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif

#define ALL_FS_RIGHTS                                                           \
  (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE |                 \
   LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR |                 \
   LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |             \
   LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR |                 \
   LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |                 \
   LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |               \
   LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER |                     \
   LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_IOCTL_DEV)

#define FILE_RIGHTS                                                             \
  (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE |                 \
   LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_TRUNCATE |                 \
   LANDLOCK_ACCESS_FS_IOCTL_DEV)

#define DIR_RO_RIGHTS                                                           \
  (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE |                 \
   LANDLOCK_ACCESS_FS_READ_DIR)

static void fail(const char *msg) {
  fprintf(stderr, "landlock-run: %s: %s\n", msg, strerror(errno));
}

static int is_dir(const char *path) {
  struct stat st;
  return stat(path, &st) == 0 && S_ISDIR(st.st_mode);
}

static int inside(const char *root, const char *path) {
  size_t n = strlen(root);
  if (strcmp(path, root) == 0) return 1;
  if (n == 0) return 0;
  if (strncmp(path, root, n) != 0) return 0;
  return path[n] == '/' || (root[n - 1] == '/' && path[n] != '\0');
}

/* 0 = ok, 1 = caminho ausente (ignora), -1 = erro */
static int add_rule(int ruleset, const char *path, uint64_t allowed,
                    uint64_t handled) {
  struct stat st;
  if (lstat(path, &st) != 0) {
    if (errno == ENOENT || errno == ENOTDIR) return 1;
    fail(path);
    return -1;
  }
  uint64_t access = allowed & handled;
  if (!S_ISDIR(st.st_mode)) access &= FILE_RIGHTS;
  if (access == 0) return 1;
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) {
    if (errno == ENOENT) return 1;
    fail(path);
    return -1;
  }
  struct landlock_path_beneath_attr attr;
  memset(&attr, 0, sizeof(attr));
  attr.allowed_access = access;
  attr.parent_fd = fd;
  int rc = syscall(__NR_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH,
                   &attr, 0);
  int saved = errno;
  close(fd);
  if (rc != 0 && !(saved == ENOENT || saved == EINVAL)) {
    errno = saved;
    fail(path);
    return -1;
  }
  if (rc != 0 && saved == EINVAL && !S_ISDIR(st.st_mode)) {
    /* bits inválidos para arquivo em ABI antiga: tenta só leitura */
    return 1;
  }
  return rc == 0 ? 0 : 1;
}

static void mkdirs(const char *path) {
  char buf[PATH_MAX];
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(buf)) return;
  memcpy(buf, path, len + 1);
  for (size_t i = 1; i < len; i++) {
    if (buf[i] == '/') {
      buf[i] = '\0';
      mkdir(buf, 0700);
      buf[i] = '/';
    }
  }
  mkdir(buf, 0700);
}

static char **build_env(const char *root, const char *home, const char *tmp,
                        const char *harness) {
  char pathbuf[PATH_MAX * 2];
  if (harness && *harness)
    snprintf(pathbuf, sizeof(pathbuf), "%s/.bun/bin:/usr/local/bin:/usr/bin:/bin",
             harness);
  else
    snprintf(pathbuf, sizeof(pathbuf), "/usr/local/bin:/usr/bin:/bin");
  const char *fmt[] = {
      "PATH=%s",           "HOME=%s",          "TMPDIR=%s",
      "LANG=C.UTF-8",      "LC_ALL=C.UTF-8",   "TERM=dumb",
      "CI=1",              "NO_COLOR=1",       "FORCE_COLOR=0",
      "PAGER=cat",         "GIT_PAGER=cat",    "GH_PAGER=cat",
      "GIT_TERMINAL_PROMPT=0", "GIT_EDITOR=false", "GIT_SEQUENCE_EDITOR=false",
      "GIT_OPTIONAL_LOCKS=0",  "DEBIAN_FRONTEND=noninteractive",
      "PIP_NO_INPUT=1",    "PIP_PROGRESS_BAR=off",
      "CARGO_TERM_PROGRESS_WHEN=never",
      "BUN_INSTALL=%s/.bun", "BUN_INSTALL_CACHE_DIR=%s/.bun/install/cache",
      "XDG_CACHE_HOME=%s/.cache", "XDG_CONFIG_HOME=%s/.config",
      "XDG_DATA_HOME=%s/.local", "SHELL=/bin/bash", "USER=workdev",
      NULL};
  size_t n = 0;
  while (fmt[n]) n++;
  char **env = calloc(n + 1, sizeof(char *));
  if (!env) return NULL;
  size_t j = 0;
  char line[PATH_MAX * 2 + 32];
#define ADD(...)                                                                \
  do {                                                                          \
    snprintf(line, sizeof(line), __VA_ARGS__);                                  \
    env[j++] = strdup(line);                                                    \
  } while (0)
  for (size_t i = 0; i < n; i++) {
    if (strcmp(fmt[i], "PATH=%s") == 0)
      ADD("PATH=%s", pathbuf);
    else if (strcmp(fmt[i], "HOME=%s") == 0)
      ADD("HOME=%s", home);
    else if (strcmp(fmt[i], "TMPDIR=%s") == 0)
      ADD("TMPDIR=%s", tmp);
    else if (strchr(fmt[i], '%'))
      ADD(fmt[i], home);
    else
      ADD("%s", fmt[i]);
  }
  (void)root;
  env[j] = NULL;
  return env;
#undef ADD
}

/* executa cmd procurando no PATH limpo */
static void exec_clean(char *const argv[], char **env) {
  const char *cmd = argv[0];
  if (strchr(cmd, '/')) {
    execve(cmd, argv, env);
    fail(cmd);
    _exit(127);
  }
  const char *path = "/usr/local/bin:/usr/bin:/bin";
  for (size_t i = 0; env && env[i]; i++)
    if (strncmp(env[i], "PATH=", 5) == 0) path = env[i] + 5;
  char buf[PATH_MAX];
  const char *p = path;
  while (*p) {
    const char *q = strchr(p, ':');
    size_t len = q ? (size_t)(q - p) : strlen(p);
    if (len > 0 && len < sizeof(buf) - strlen(cmd) - 2) {
      memcpy(buf, p, len);
      buf[len] = '/';
      strcpy(buf + len + 1, cmd);
      execve(buf, argv, env);
    }
    if (!q) break;
    p = q + 1;
  }
  fail(cmd);
  _exit(127);
}

int main(int argc, char **argv) {
  char *root = NULL, *shell = NULL, *command = NULL;
  char **exec_argv = NULL;
  int i = 1;
  if (argc >= 2 && strcmp(argv[1], "-c") == 0) {
    if (argc < 3) {
      fprintf(stderr, "landlock-run: uso: -c <comando>\n");
      return 2;
    }
    command = argv[2];
    const char *r = getenv("WORKDEV_SANDBOX_ROOT");
    root = r ? strdup(r) : NULL;
    const char *s = getenv("WORKDEV_SANDBOX_SHELL");
    shell = s && *s ? strdup(s) : strdup("/bin/bash");
  } else {
    for (i = 1; i < argc; i++) {
      if (strcmp(argv[i], "--root") == 0 && i + 1 < argc) {
        root = strdup(argv[++i]);
      } else if (strcmp(argv[i], "--") == 0) {
        exec_argv = &argv[++i];
        break;
      } else {
        exec_argv = &argv[i];
        break;
      }
    }
  }
  if (!root || !*root) {
    fprintf(stderr,
            "landlock-run: defina --root <dir> ou WORKDEV_SANDBOX_ROOT\n");
    return 2;
  }
  if (!exec_argv && !command) {
    fprintf(stderr, "landlock-run: uso: -c <comando> | --root <dir> -- <cmd>\n");
    return 2;
  }

  char realroot[PATH_MAX];
  if (!realpath(root, realroot)) {
    fail("raiz inválida");
    return 2;
  }
  char cwd[PATH_MAX];
  if (!getcwd(cwd, sizeof(cwd))) {
    fail("getcwd");
    return 2;
  }
  char realcwd[PATH_MAX];
  if (!realpath(cwd, realcwd)) {
    fail("cwd inválido");
    return 2;
  }
  if (!inside(realroot, realcwd)) {
    fprintf(stderr, "landlock-run: cwd fora do projeto (%s)\n", realcwd);
    return 3;
  }

  /* harness = <dir>/.home/bin/landlock-run -> sobe 2 níveis e tira /.home */
  char exe[PATH_MAX], harness[PATH_MAX] = "";
  ssize_t el = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
  if (el > 0) {
    exe[el] = '\0';
    for (int k = 0; k < 2; k++) {
      char *p = strrchr(exe, '/');
      if (p) *p = '\0';
    }
    const char suffix[] = "/.home";
    size_t xl = strlen(exe), sl = strlen(suffix);
    if (xl > sl && strcmp(exe + xl - sl, suffix) == 0) {
      exe[xl - sl] = '\0';
      snprintf(harness, sizeof(harness), "%s", exe);
    }
  }

  char sandbox_home[PATH_MAX], sandbox_tmp[PATH_MAX], bun_dir[PATH_MAX];
  snprintf(sandbox_home, sizeof(sandbox_home),
           "%s/node_modules/.cache/workdev-home", realroot);
  snprintf(sandbox_tmp, sizeof(sandbox_tmp),
           "%s/node_modules/.cache/workdev-tmp", realroot);
  mkdirs(sandbox_home);
  mkdirs(sandbox_tmp);
  if (harness[0]) snprintf(bun_dir, sizeof(bun_dir), "%s/.bun", harness);

  int abi = syscall(__NR_landlock_create_ruleset, NULL, 0,
                    LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 1) {
    fprintf(stderr,
            "landlock-run: Landlock indisponível (%s); recusando executar sem "
            "isolamento\n",
            strerror(errno));
    return 4;
  }
  uint64_t handled = ALL_FS_RIGHTS;
  if (abi < 2) handled &= ~LANDLOCK_ACCESS_FS_REFER;
  if (abi < 3) handled &= ~LANDLOCK_ACCESS_FS_TRUNCATE;
  if (abi < 5) handled &= ~LANDLOCK_ACCESS_FS_IOCTL_DEV;

  struct landlock_ruleset_attr attr;
  memset(&attr, 0, sizeof(attr));
  attr.handled_access_fs = handled;
  int ruleset = syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0);
  if (ruleset < 0) {
    fail("landlock_create_ruleset");
    return 4;
  }

  const char *ro_dirs[] = {"/usr",     "/bin",  "/sbin", "/lib", "/lib32",
                           "/lib64",   "/libx32", "/etc", "/proc", "/sys",
                           "/dev",     "/run/systemd/resolve", NULL};
  for (int k = 0; ro_dirs[k]; k++)
    add_rule(ruleset, ro_dirs[k], DIR_RO_RIGHTS, handled);
  add_rule(ruleset, "/dev/null",
           LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE |
               LANDLOCK_ACCESS_FS_TRUNCATE | LANDLOCK_ACCESS_FS_IOCTL_DEV,
           handled);
  add_rule(ruleset, "/dev/zero", LANDLOCK_ACCESS_FS_READ_FILE, handled);
  add_rule(ruleset, "/dev/urandom", LANDLOCK_ACCESS_FS_READ_FILE, handled);
  add_rule(ruleset, "/dev/random", LANDLOCK_ACCESS_FS_READ_FILE, handled);
  if (harness[0] && is_dir(bun_dir))
    add_rule(ruleset, bun_dir, DIR_RO_RIGHTS, handled);
  int pr = add_rule(ruleset, realroot, handled, handled);
  if (pr != 0) {
    fprintf(stderr, "landlock-run: não consegui liberar o projeto %s\n",
            realroot);
    close(ruleset);
    return 5;
  }

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    fail("PR_SET_NO_NEW_PRIVS");
    close(ruleset);
    return 4;
  }
  if (syscall(__NR_landlock_restrict_self, ruleset, 0) != 0) {
    fail("landlock_restrict_self");
    close(ruleset);
    return 4;
  }
  close(ruleset);

  char **env = build_env(realroot, sandbox_home, sandbox_tmp, harness);
  if (!env) {
    fprintf(stderr, "landlock-run: sem memória\n");
    return 5;
  }

  if (command) {
    char *sh_argv[4];
    sh_argv[0] = shell;
    sh_argv[1] = "-c";
    sh_argv[2] = command;
    sh_argv[3] = NULL;
    exec_clean(sh_argv, env);
  }
  exec_clean(exec_argv, env);
  return 127;
}
