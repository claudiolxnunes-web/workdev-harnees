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
#include <signal.h>
#include <stddef.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/openat2.h>
#include <linux/seccomp.h>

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
    snprintf(pathbuf, sizeof(pathbuf),
             "%s/skills/.venv/bin:%s/.bun/bin:/usr/local/bin:/usr/bin:/bin",
             harness, harness);
  else
    snprintf(pathbuf, sizeof(pathbuf), "/usr/local/bin:/usr/bin:/bin");
  const char *fmt[] = {
      "PATH=%s",           "HOME=%s",          "TMPDIR=%s",
      "NODE_PATH=%s",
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
    else if (strcmp(fmt[i], "NODE_PATH=%s") == 0) {
      if (harness && *harness)
        ADD("NODE_PATH=%s/skills/node_modules", harness);
      else
        ADD("NODE_PATH=");
    }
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


/* ------------------------------------------------------------------ */
/* Guarda de .git: supervisor seccomp (user notification) no pai.      */
/* O filho recebe Landlock + filtro seccomp que notifica o pai antes  */
/* de qualquer operação que modifique caminhos; o pai inspeciona o     */
/* argumento (via /proc/pid/mem) e nega com EACCES o que toca .git.    */
/* ------------------------------------------------------------------ */

static volatile pid_t g_child = -1;

static void fwd_signal(int sig) {
  if (g_child > 0) kill(g_child, sig);
}

static int read_mem(pid_t pid, unsigned long addr, void *buf, size_t len) {
  struct iovec local = {.iov_base = buf, .iov_len = len};
  struct iovec remote = {.iov_base = (void *)addr, .iov_len = len};
  ssize_t r = process_vm_readv(pid, &local, 1, &remote, 1, 0);
  if (r == (ssize_t)len) return 0;
  char p[64];
  snprintf(p, sizeof(p), "/proc/%d/mem", (int)pid);
  int fd = open(p, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  ssize_t n = pread(fd, buf, len, (off_t)addr);
  close(fd);
  return n == (ssize_t)len ? 0 : -1;
}

static int read_child_cstr(pid_t pid, unsigned long addr, char *out, size_t max) {
  if (!addr || max == 0) return -1;
  size_t off = 0;
  while (off + 1 < max) {
    unsigned long cur = addr + off;
    size_t page_rem = 4096 - (size_t)(cur & 4095);
    size_t chunk = 64;
    if (chunk > max - 1 - off) chunk = max - 1 - off;
    if (chunk > page_rem) chunk = page_rem;
    char tmp[64];
    if (read_mem(pid, cur, tmp, chunk) != 0) return -1;
    for (size_t i = 0; i < chunk; i++) {
      out[off + i] = tmp[i];
      if (tmp[i] == '\0') return 0;
    }
    off += chunk;
  }
  out[max - 1] = '\0';
  return 0;
}

static int has_git_component(const char *p) {
  const char *s = p;
  while (s && *s) {
    while (*s == '/') s++;
    const char *e = s;
    while (*e && *e != '/') e++;
    size_t n = (size_t)(e - s);
    if (n == 4 && memcmp(s, ".git", 4) == 0) return 1;
    s = e;
  }
  return 0;
}

static int normalize_path(const char *in, char *out, size_t n) {
  if (strlen(in) >= PATH_MAX || n < 2) return -1;
  out[0] = '/';
  out[1] = '\0';
  size_t len = 1;
  const char *s = in;
  while (*s) {
    while (*s == '/') s++;
    const char *e = s;
    while (*e && *e != '/') e++;
    size_t cl = (size_t)(e - s);
    if (cl == 0) break;
    if (cl == 1 && s[0] == '.') {
      s = e;
      continue;
    }
    if (cl == 2 && s[0] == '.' && s[1] == '.') {
      if (len > 1) {
        size_t k = len;
        while (k > 1 && out[k - 1] != '/') k--;
        if (k > 1) k--;
        out[k] = '\0';
        len = k;
      }
      s = e;
      continue;
    }
    if (len > 1) {
      if (len + 1 >= n) return -1;
      out[len++] = '/';
    }
    if (len + cl >= n) return -1;
    memcpy(out + len, s, cl);
    len += cl;
    out[len] = '\0';
    s = e;
  }
  if (len == 0) {
    out[0] = '/';
    out[1] = '\0';
  }
  return 0;
}

static int resolve_existing_prefix(const char *norm, char *out, size_t n) {
  char prefix[PATH_MAX];
  if (strlen(norm) >= sizeof(prefix)) return -1;
  strcpy(prefix, norm);
  size_t len = strlen(prefix);
  while (len > 1) {
    char rp[PATH_MAX];
    if (realpath(prefix, rp)) {
      return snprintf(out, n, "%s%s", rp, norm + len) < (int)n ? 0 : -1;
    }
    while (len > 1 && prefix[len - 1] != '/') len--;
    if (len > 1) len--;
    prefix[len] = '\0';
  }
  char rp[PATH_MAX];
  if (!realpath("/", rp)) return -1;
  return snprintf(out, n, "%s%s", rp, norm + 1) < (int)n ? 0 : -1;
}

static int base_for_fd(pid_t pid, int dirfd, char *out, size_t n) {
  char p[64];
  if (dirfd == AT_FDCWD)
    snprintf(p, sizeof(p), "/proc/%d/cwd", (int)pid);
  else
    snprintf(p, sizeof(p), "/proc/%d/fd/%d", (int)pid, dirfd);
  ssize_t r = readlink(p, out, n - 1);
  if (r <= 0) return -1;
  out[r] = '\0';
  return 0;
}

/* 1 = negar, 0 = permitir */
static int path_is_git(pid_t pid, int dirfd, unsigned long addr) {
  char raw[PATH_MAX];
  if (read_child_cstr(pid, addr, raw, sizeof(raw)) != 0) {
    if (getenv("WORKDEV_SANDBOX_DEBUG")) fprintf(stderr, "[sb] read cstr fail addr=%lx\n", addr);
    return 1;
  }
  char full[PATH_MAX * 2];
  if (raw[0] == '/') {
    snprintf(full, sizeof(full), "%s", raw);
  } else {
    char base[PATH_MAX];
    if (base_for_fd(pid, dirfd, base, sizeof(base)) != 0) return 1;
    snprintf(full, sizeof(full), "%s/%s", base, raw);
  }
  char norm[PATH_MAX];
  if (normalize_path(full, norm, sizeof(norm)) != 0) return 1;
  if (has_git_component(norm)) {
    if (getenv("WORKDEV_SANDBOX_DEBUG")) fprintf(stderr, "[sb] deny lexical %s\n", norm);
    return 1;
  }
  char real[PATH_MAX * 2];
  if (resolve_existing_prefix(norm, real, sizeof(real)) == 0) {
    if (has_git_component(real)) {
      if (getenv("WORKDEV_SANDBOX_DEBUG")) fprintf(stderr, "[sb] deny real %s (norm %s)\n", real, norm);
      return 1;
    }
  }
  return 0;
}

static int fd_is_git(pid_t pid, int fd) {
  char p[64], out[PATH_MAX];
  snprintf(p, sizeof(p), "/proc/%d/fd/%d", (int)pid, fd);
  ssize_t r = readlink(p, out, sizeof(out) - 1);
  if (r <= 0) return 1;
  out[r] = '\0';
  const char *del = " (deleted)";
  size_t dl = strlen(del);
  if ((size_t)r > dl && strcmp(out + r - dl, del) == 0) out[r - dl] = '\0';
  return has_git_component(out);
}

static int is_write_flags(int flags) {
  int acc = flags & O_ACCMODE;
  if (acc == O_WRONLY || acc == O_RDWR) return 1;
  if (flags & (O_CREAT | O_TRUNC | O_APPEND)) return 1;
#ifdef O_TMPFILE
  if ((flags & O_TMPFILE) == O_TMPFILE) return 1;
#endif
  return 0;
}

static int handle_notif(pid_t pid, struct seccomp_notif *req) {
  pid = (pid_t)req->pid;
  const __u64 *a = req->data.args;
  int nr = req->data.nr;
  switch (nr) {
  case __NR_open:
    return is_write_flags((int)a[1]) && path_is_git(pid, AT_FDCWD, (unsigned long)a[0]);
  case __NR_openat:
    return is_write_flags((int)a[2]) && path_is_git(pid, (int)a[0], (unsigned long)a[1]);
  case __NR_openat2: {
    struct open_how how;
    if (read_mem(pid, (unsigned long)a[2], &how, sizeof(how)) != 0) return 1;
    return is_write_flags((int)how.flags) && path_is_git(pid, (int)a[0], (unsigned long)a[1]);
  }
  case __NR_creat:
  case __NR_mkdir:
  case __NR_rmdir:
  case __NR_unlink:
  case __NR_truncate:
  case __NR_chmod:
  case __NR_chown:
  case __NR_lchown:
  case __NR_mknod:
  case __NR_setxattr:
  case __NR_lsetxattr:
  case __NR_removexattr:
  case __NR_lremovexattr:
#ifdef __NR_utime
  case __NR_utime:
#endif
#ifdef __NR_utimes
  case __NR_utimes:
#endif
    return path_is_git(pid, AT_FDCWD, (unsigned long)a[0]);
  case __NR_mkdirat:
  case __NR_unlinkat:
  case __NR_fchmodat:
  case __NR_fchownat:
#ifdef __NR_fchmodat2
  case __NR_fchmodat2:
#endif
  case __NR_mknodat:
  case __NR_futimesat:
  case __NR_utimensat:
    if (nr == __NR_utimensat && a[1] == 0) return fd_is_git(pid, (int)a[0]);
    return path_is_git(pid, (int)a[0], (unsigned long)a[1]);
  case __NR_rename:
  case __NR_link:
    return path_is_git(pid, AT_FDCWD, (unsigned long)a[0]) || path_is_git(pid, AT_FDCWD, (unsigned long)a[1]);
  case __NR_renameat:
  case __NR_renameat2:
  case __NR_linkat:
    return path_is_git(pid, (int)a[0], (unsigned long)a[1]) || path_is_git(pid, (int)a[2], (unsigned long)a[3]);
  case __NR_symlink:
    return path_is_git(pid, AT_FDCWD, (unsigned long)a[1]);
  case __NR_symlinkat:
    return path_is_git(pid, (int)a[1], (unsigned long)a[2]);
  case __NR_fchmod:
  case __NR_fchown:
  case __NR_ftruncate:
  case __NR_fsetxattr:
  case __NR_fremovexattr:
    return fd_is_git(pid, (int)a[0]);
  default:
    return 1;
  }
}

static void answer_notif(int lfd, struct seccomp_notif *req, int deny) {
  struct seccomp_notif_resp resp;
  memset(&resp, 0, sizeof(resp));
  resp.id = req->id;
  if (deny) {
    resp.error = -EACCES;
  } else {
    resp.flags = SECCOMP_USER_NOTIF_FLAG_CONTINUE;
  }
  if (ioctl(lfd, SECCOMP_IOCTL_NOTIF_SEND, &resp) < 0 && errno != ENOENT) {
    /* o filho pode ter morrido; o loop de recv encerra */
  }
}

static int install_git_guard(void) {
  static const int always[] = {
      __NR_creat,      __NR_mkdir,      __NR_mkdirat,    __NR_rmdir,
      __NR_unlink,     __NR_unlinkat,   __NR_rename,     __NR_renameat,
      __NR_renameat2,  __NR_link,       __NR_linkat,     __NR_symlink,
      __NR_symlinkat,  __NR_mknod,      __NR_mknodat,    __NR_truncate,
      __NR_chmod,      __NR_fchmodat,   __NR_chown,      __NR_lchown,
      __NR_fchownat,   __NR_futimesat,  __NR_utimensat,  __NR_setxattr,
      __NR_lsetxattr,  __NR_fsetxattr,  __NR_removexattr,__NR_lremovexattr,
      __NR_fremovexattr, __NR_fchmod,   __NR_fchown,     __NR_ftruncate,
#ifdef __NR_utime
      __NR_utime,
#endif
#ifdef __NR_utimes
      __NR_utimes,
#endif
#ifdef __NR_fchmodat2
      __NR_fchmodat2,
#endif
  };
  struct sock_filter f[256];
  size_t n = 0;
#define EMIT_STMT(code_, k_)                                                   \
  do {                                                                         \
    f[n].code = (code_);                                                       \
    f[n].jt = 0;                                                               \
    f[n].jf = 0;                                                               \
    f[n].k = (k_);                                                             \
    n++;                                                                       \
  } while (0)
#define EMIT_JUMP(code_, k_, jt_, jf_)                                         \
  do {                                                                         \
    f[n].code = (code_);                                                       \
    f[n].jt = (jt_);                                                           \
    f[n].jf = (jf_);                                                           \
    f[n].k = (k_);                                                             \
    n++;                                                                       \
  } while (0)
  int wmask = O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND;
#ifdef O_TMPFILE
  wmask |= O_TMPFILE;
#endif
  EMIT_STMT(BPF_LD | BPF_W | BPF_ABS,
                offsetof(struct seccomp_data, arch));
  EMIT_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_X86_64, 1, 0);
  EMIT_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS);
  EMIT_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
  /* openat: notifica só escrita */
  EMIT_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_openat, 0, 4);
  EMIT_STMT(BPF_LD | BPF_W | BPF_ABS,
                offsetof(struct seccomp_data, args[2]));
  EMIT_STMT(BPF_ALU | BPF_AND | BPF_K, (uint32_t)wmask);
  EMIT_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0);
  EMIT_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);
  /* open: notifica só escrita */
  EMIT_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_open, 0, 4);
  EMIT_STMT(BPF_LD | BPF_W | BPF_ABS,
                offsetof(struct seccomp_data, args[1]));
  EMIT_STMT(BPF_ALU | BPF_AND | BPF_K, (uint32_t)wmask);
  EMIT_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 1, 0);
  EMIT_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);
  /* openat2 (flags em struct): sempre notifica, o pai lê o struct */
  EMIT_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_openat2, 0, 1);
  EMIT_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);
  for (size_t i = 0; i < sizeof(always) / sizeof(always[0]); i++) {
    EMIT_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)always[i], 0, 1);
    EMIT_STMT(BPF_RET | BPF_K, SECCOMP_RET_USER_NOTIF);
  }
  EMIT_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);
  struct sock_fprog prog;
  prog.len = (unsigned short)n;
  prog.filter = f;
  return (int)syscall(__NR_seccomp, SECCOMP_SET_MODE_FILTER,
                      SECCOMP_FILTER_FLAG_NEW_LISTENER, &prog);
}

static int send_fd(int sock, int fd) {
  char buf[1] = {'x'};
  struct iovec io = {.iov_base = buf, .iov_len = 1};
  char cbuf[CMSG_SPACE(sizeof(int))];
  memset(cbuf, 0, sizeof(cbuf));
  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_iov = &io;
  msg.msg_iovlen = 1;
  msg.msg_control = cbuf;
  msg.msg_controllen = sizeof(cbuf);
  struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  c->cmsg_level = SOL_SOCKET;
  c->cmsg_type = SCM_RIGHTS;
  c->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(c), &fd, sizeof(int));
  return (int)sendmsg(sock, &msg, 0);
}

static int recv_fd(int sock) {
  char buf[1];
  struct iovec io = {.iov_base = buf, .iov_len = 1};
  char cbuf[CMSG_SPACE(sizeof(int))];
  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_iov = &io;
  msg.msg_iovlen = 1;
  msg.msg_control = cbuf;
  msg.msg_controllen = sizeof(cbuf);
  if (recvmsg(sock, &msg, 0) <= 0) return -1;
  struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
  if (!c || c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS) return -1;
  int fd;
  memcpy(&fd, CMSG_DATA(c), sizeof(int));
  return fd;
}

static void supervise(pid_t child, int lfd) {
  for (;;) {
    struct seccomp_notif req;
    memset(&req, 0, sizeof(req));
    if (ioctl(lfd, SECCOMP_IOCTL_NOTIF_RECV, &req) < 0) {
      if (errno == EINTR) {
        if (waitpid(child, NULL, WNOHANG) == child) break;
        continue;
      }
      break;
    }
    int deny = handle_notif(child, &req);
    answer_notif(lfd, &req, deny);
  }
}

int main(int argc, char **argv) {
  char *root = NULL, *shell = NULL, *command = NULL;
  char **exec_argv = NULL;
  int cline_access = 0;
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
      } else if (strcmp(argv[i], "--cline") == 0) {
        cline_access = 1;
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
  char cline_dir[PATH_MAX] = "", cline_data[PATH_MAX] = "";
  if (cline_access && harness[0]) {
    snprintf(cline_dir, sizeof(cline_dir), "%s/.home/cline", harness);
    snprintf(cline_data, sizeof(cline_data), "%s/.home/cline/data", harness);
  }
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
  char skills_dir[PATH_MAX] = "";
  if (harness[0]) snprintf(skills_dir, sizeof(skills_dir), "%s/skills", harness);
  if (skills_dir[0] && is_dir(skills_dir))
    add_rule(ruleset, skills_dir, DIR_RO_RIGHTS, handled);
  /* Opcional (--cline): CLI do Cline lê sua instalação e grava apenas o estado
   * em .home/cline/data. Sem a flag, nada disso é acessível. */
  if (cline_dir[0] && is_dir(cline_dir))
    add_rule(ruleset, cline_dir, DIR_RO_RIGHTS, handled);
  if (cline_data[0] && is_dir(cline_data))
    add_rule(ruleset, cline_data, handled, handled);
  int pr = add_rule(ruleset, realroot, handled, handled);
  if (pr != 0) {
    fprintf(stderr, "landlock-run: não consegui liberar o projeto %s\n",
            realroot);
    close(ruleset);
    return 5;
  }

  char **env = build_env(realroot, sandbox_home, sandbox_tmp, harness);
  if (!env) {
    fprintf(stderr, "landlock-run: sem memória\n");
    close(ruleset);
    return 5;
  }
  if (cline_access) {
    size_t en = 0;
    while (env[en]) en++;
    char **env2 = realloc(env, (en + 3) * sizeof(char *));
    if (env2) {
      env = env2;
      env[en++] = strdup("CLINE_TRUST_WORKSPACE=1");
      env[en++] = strdup("CLINE_LOG_ENABLED=0");
      env[en] = NULL;
    }
  }

  int sv[2];
  if (socketpair(AF_UNIX, SOCK_SEQPACKET, 0, sv) != 0) {
    fail("socketpair");
    close(ruleset);
    return 4;
  }
  pid_t child = fork();
  if (child < 0) {
    fail("fork");
    close(ruleset);
    return 4;
  }
  if (child == 0) {
    close(sv[1]);
    prctl(PR_SET_PDEATHSIG, SIGKILL);
    if (getppid() == 1) _exit(4);
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
      fail("PR_SET_NO_NEW_PRIVS");
      _exit(4);
    }
    if (syscall(__NR_landlock_restrict_self, ruleset, 0) != 0) {
      fail("landlock_restrict_self");
      _exit(4);
    }
    close(ruleset);
    int lfd = install_git_guard();
    if (lfd < 0) {
      fprintf(stderr, "landlock-run: seccomp indisponível (%s); recusando executar sem bloquear .git\n",
              strerror(errno));
      _exit(4);
    }
    if (send_fd(sv[0], lfd) < 0) {
      fail("sendmsg seccomp");
      _exit(4);
    }
    close(lfd);
    char ack;
    if (read(sv[0], &ack, 1) != 1) _exit(4);
    close(sv[0]);
    if (command) {
      char *sh_argv[4];
      sh_argv[0] = shell;
      sh_argv[1] = "-c";
      sh_argv[2] = command;
      sh_argv[3] = NULL;
      exec_clean(sh_argv, env);
    }
    exec_clean(exec_argv, env);
    _exit(127);
  }
  close(sv[0]);
  close(ruleset);
  g_child = child;
  signal(SIGTERM, fwd_signal);
  signal(SIGINT, fwd_signal);
  signal(SIGHUP, fwd_signal);
  int lfd = recv_fd(sv[1]);
  if (lfd < 0) {
    close(sv[1]);
    int st;
    if (waitpid(child, &st, 0) < 0) return 4;
    return WIFEXITED(st) ? WEXITSTATUS(st) : 4;
  }
  char ack = 'g';
  if (write(sv[1], &ack, 1) != 1) {
    close(lfd);
    close(sv[1]);
    kill(child, SIGKILL);
    waitpid(child, NULL, 0);
    return 4;
  }
  close(sv[1]);
  supervise(child, lfd);
  close(lfd);
  int st = 0;
  while (waitpid(child, &st, 0) < 0) {
    if (errno != EINTR) return 4;
  }
  if (WIFEXITED(st)) return WEXITSTATUS(st);
  if (WIFSIGNALED(st)) return 128 + WTERMSIG(st);
  return 4;
}
