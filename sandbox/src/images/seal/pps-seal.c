/*
 * Seals an extracted image layer with fs-verity, and says whether one is still sealed.
 *
 *   pps-seal seal <root>    enable fs-verity on every regular file under <root>
 *   pps-seal check <root>   succeed only if every regular file under <root> has it
 *   pps-seal seal-file <file>  enable fs-verity, then print its measured SHA-256
 *   pps-seal measure <file>    print the measured SHA-256, without reading file data
 *
 * A sealed file can no longer be written, and the kernel checks every block read from it
 * against a hash tree built when it was sealed, so its contents either stay what they were
 * or fail to read. `check` asks the kernel for each file's verity attribute (statx); it reads
 * no file contents and no hash trees, which is what makes it cheap enough for every boot.
 *
 * Symlinks are never followed and other filesystems are never entered: the tree belongs to
 * an image, and an image decides what its symlinks say.
 *
 * Exit status: 0 done / all sealed; 3 this filesystem cannot seal files (no fs-verity);
 * 4 check found a regular file that is not sealed; 1 anything else, with the cause on stderr.
 *
 * Node has no ioctl, and the fsverity command line tool is one process per file; a layer
 * holds tens of thousands of files.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <unistd.h>

/* Stable kernel ABI since Linux 5.4 (include/uapi/linux/fsverity.h), restated so the helper
 * builds against any libc headers. */
struct verity_enable_arg {
  uint32_t version;
  uint32_t hash_algorithm;
  uint32_t block_size;
  uint32_t salt_size;
  uint64_t salt_ptr;
  uint32_t sig_size;
  uint32_t reserved1;
  uint64_t sig_ptr;
  uint64_t reserved2[11];
};
#define VERITY_ENABLE _IOW('f', 133, struct verity_enable_arg)
struct verity_digest {
  uint16_t algorithm;
  uint16_t size;
  uint8_t bytes[];
};
#define VERITY_MEASURE _IOWR('f', 134, struct verity_digest)
#define VERITY_SHA256 1
#ifndef STATX_ATTR_VERITY
#define STATX_ATTR_VERITY 0x00100000
#endif

enum { DONE = 0, FAILED = 1, CANNOT_SEAL = 3, UNSEALED_FILE = 4 };

static int sealing;
static dev_t root_device;

static int fail(const char *what, const char *path) {
  fprintf(stderr, "pps-seal: %s %s: %s\n", what, path, strerror(errno));
  return FAILED;
}

static int enable(int fd, const char *path) {
  struct verity_enable_arg arg;
  memset(&arg, 0, sizeof arg);
  arg.version = 1;
  arg.hash_algorithm = VERITY_SHA256;
  arg.block_size = 4096;
  int status = DONE;
  /* EEXIST: already sealed, by an earlier run or through another hard link. */
  if (ioctl(fd, VERITY_ENABLE, &arg) < 0 && errno != EEXIST) {
    /* No fs-verity in this kernel or filesystem, or a page size it cannot hash at. */
    int unsupported = errno == ENOTTY || errno == EOPNOTSUPP || errno == EINVAL;
    status = unsupported ? CANNOT_SEAL : fail("seal", path);
  }
  return status;
}

static int seal(int dirfd, const char *name, const char *path) {
  int fd = openat(dirfd, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (fd < 0) return fail("open", path);
  int status = enable(fd, path);
  close(fd);
  return status;
}

static int measure(int fd, const char *path) {
  struct { uint16_t algorithm, size; uint8_t bytes[64]; } digest = { .size = 64 };
  if (ioctl(fd, VERITY_MEASURE, &digest) < 0) {
    if (errno == ENODATA) return UNSEALED_FILE;
    if (errno == ENOTTY || errno == EOPNOTSUPP) return CANNOT_SEAL;
    return fail("measure", path);
  }
  if (digest.algorithm != VERITY_SHA256 || digest.size != 32) return CANNOT_SEAL;
  for (int i = 0; i < digest.size; i++) printf("%02x", digest.bytes[i]);
  puts("");
  return DONE;
}

static int file_measure(const char *path, int seal_first) {
  int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return fail("open", path);
  struct stat info;
  int status;
  if (fstat(fd, &info) < 0) status = fail("stat", path);
  else if (!S_ISREG(info.st_mode)) status = UNSEALED_FILE;
  else {
    status = seal_first ? enable(fd, path) : DONE;
    if (status == DONE) status = measure(fd, path);
  }
  close(fd);
  return status;
}

static int check(int dirfd, const char *name, const char *path) {
  struct statx info;
  if (statx(dirfd, name, AT_SYMLINK_NOFOLLOW, STATX_TYPE, &info) < 0) return fail("stat", path);
  /* A filesystem that does not report the attribute cannot vouch for anything. */
  if (!(info.stx_attributes_mask & STATX_ATTR_VERITY)) return CANNOT_SEAL;
  return (info.stx_attributes & STATX_ATTR_VERITY) ? DONE : UNSEALED_FILE;
}

/* `path` is the directory's path relative to the root, "" for the root itself. */
static int walk(int dirfd, const char *path) {
  DIR *dir = fdopendir(dirfd);
  if (!dir) { close(dirfd); return fail("read", path); }

  int status = DONE;
  struct dirent *entry;
  while (status == DONE && (errno = 0, entry = readdir(dir))) {
    if (!strcmp(entry->d_name, ".") || !strcmp(entry->d_name, "..")) continue;
    size_t length = strlen(path) + strlen(entry->d_name) + 2;
    char *child = malloc(length);
    if (!child) { status = fail("list", path); break; }
    snprintf(child, length, "%s%s%s", path, *path ? "/" : "", entry->d_name);

    struct stat info;
    if (fstatat(dirfd, entry->d_name, &info, AT_SYMLINK_NOFOLLOW) < 0) {
      status = fail("stat", child);
    } else if (S_ISREG(info.st_mode)) {
      status = sealing ? seal(dirfd, entry->d_name, child) : check(dirfd, entry->d_name, child);
    } else if (S_ISDIR(info.st_mode) && info.st_dev == root_device) {
      int fd = openat(dirfd, entry->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      status = fd < 0 ? fail("open", child) : walk(fd, child);
    }
    free(child);
  }
  if (status == DONE && errno) status = fail("read", path);
  closedir(dir);
  return status;
}

int main(int argc, char **argv) {
  if (argc != 3) {
    fprintf(stderr, "usage: pps-seal seal|check|seal-file|measure <path>\n");
    return FAILED;
  }
  if (!strcmp(argv[1], "measure")) return file_measure(argv[2], 0);
  if (!strcmp(argv[1], "seal-file")) return file_measure(argv[2], 1);
  if (strcmp(argv[1], "seal") && strcmp(argv[1], "check")) return FAILED;
  sealing = !strcmp(argv[1], "seal");
  int fd = open(argv[2], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  struct stat info;
  if (fd < 0 || fstat(fd, &info) < 0) return fail("open", argv[2]);
  root_device = info.st_dev;
  return walk(fd, "");
}
