#define _XOPEN_SOURCE 700

#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <unistd.h>

uint32_t mono_posix_euid(void) {
    return (uint32_t)geteuid();
}

int32_t mono_posix_stat_uid(const char *path, int32_t follow, uint32_t *out_uid) {
    if (path == NULL || out_uid == NULL) {
        errno = EINVAL;
        return -1;
    }
    struct stat st;
    int rc = follow ? stat(path, &st) : lstat(path, &st);
    if (rc != 0) {
        return -1;
    }
    *out_uid = (uint32_t)st.st_uid;
    return 0;
}

// Expects mode in 0..=07777; higher bits are silently truncated on macOS (16-bit mode_t).
int32_t mono_posix_chmod(const char *path, uint32_t mode) {
    if (path == NULL) {
        errno = EINVAL;
        return -1;
    }
    return chmod(path, (mode_t)mode) == 0 ? 0 : -1;
}

int32_t mono_posix_statfs_avail(const char *path, uint64_t *out_bytes) {
    if (path == NULL || out_bytes == NULL) {
        errno = EINVAL;
        return -1;
    }
    struct statvfs sv;
    if (statvfs(path, &sv) != 0) {
        return -1;
    }
    uint64_t blocks = (uint64_t)sv.f_bavail;
    uint64_t unit = (uint64_t)(sv.f_frsize != 0 ? sv.f_frsize : sv.f_bsize);
    if (unit != 0 && blocks > UINT64_MAX / unit) {
        *out_bytes = UINT64_MAX;
    } else {
        *out_bytes = blocks * unit;
    }
    return 0;
}

int32_t mono_posix_set_cloexec(int32_t fd, int32_t enabled) {
    int flags = fcntl(fd, F_GETFD);
    if (flags < 0) {
        return -1;
    }
    int next = enabled ? (flags | FD_CLOEXEC) : (flags & ~FD_CLOEXEC);
    if (fcntl(fd, F_SETFD, next) < 0) {
        return -1;
    }
    return 0;
}

int32_t mono_posix_rmdir(const char *path) {
    if (path == NULL) {
        errno = EINVAL;
        return -1;
    }
    return rmdir(path) == 0 ? 0 : -1;
}

int32_t mono_posix_stat_blocks(const char *path, int32_t follow, uint64_t *out_blocks) {
    if (path == NULL || out_blocks == NULL) {
        errno = EINVAL;
        return -1;
    }
    struct stat st;
    int rc = follow ? stat(path, &st) : lstat(path, &st);
    if (rc != 0) {
        return -1;
    }
    *out_blocks = st.st_blocks > 0 ? (uint64_t)st.st_blocks : 0;
    return 0;
}
