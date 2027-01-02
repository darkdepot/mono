#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#else
#define _XOPEN_SOURCE 700
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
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

static int is_ascii_ws(unsigned char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '\v' || c == '\f';
}

static int dir_is_empty_fd(int dir_fd, int *out_empty) {
    int dupfd = fcntl(dir_fd, F_DUPFD_CLOEXEC, 0);
    if (dupfd < 0) return -1;
    DIR *d = fdopendir(dupfd);
    if (d == NULL) {
        int e = errno;
        close(dupfd);
        errno = e;
        return -1;
    }
    rewinddir(d);
    int empty = 1;
    for (;;) {
        errno = 0;
        struct dirent *ent = readdir(d);
        if (ent == NULL) {
            if (errno != 0) {
                int e = errno;
                closedir(d);
                errno = e;
                return -1;
            }
            break;
        }
        if (strcmp(ent->d_name, ".") != 0 && strcmp(ent->d_name, "..") != 0) {
            empty = 0;
            break;
        }
    }
    closedir(d);
    *out_empty = empty;
    return 0;
}

static int verify_marker_fd(int dfd, uid_t me, const char *marker_name, const char *expected, int trim_ws, int allow_empty) {
    int mfd = openat(dfd, marker_name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (mfd < 0) {
        if (allow_empty && errno == ENOENT) {
            int empty = 0;
            if (dir_is_empty_fd(dfd, &empty) != 0) return -1;
            if (empty) return 0;
        }
        errno = (errno == ENOENT) ? EPERM : errno;
        return -1;
    }
    struct stat mst;
    if (fstat(mfd, &mst) != 0) {
        int e = errno;
        close(mfd);
        errno = e;
        return -1;
    }
    if (!S_ISREG(mst.st_mode) || mst.st_uid != me) {
        close(mfd);
        errno = EPERM;
        return -1;
    }
    char buf[65537];
    size_t total = 0;
    while (total < sizeof(buf)) {
        ssize_t n = read(mfd, buf + total, sizeof(buf) - total);
        if (n < 0) {
            if (errno == EINTR) continue;
            int e = errno;
            close(mfd);
            errno = e;
            return -1;
        }
        if (n == 0) break;
        total += (size_t)n;
    }
    close(mfd);
    if (total == sizeof(buf)) {
        errno = EPERM;
        return -1;
    }
    size_t start = 0;
    size_t end = total;
    if (trim_ws) {
        while (start < end && is_ascii_ws((unsigned char)buf[start])) start++;
        while (end > start && is_ascii_ws((unsigned char)buf[end - 1])) end--;
    }
    size_t exp_len = strlen(expected);
    if (end - start != exp_len || (exp_len > 0 && memcmp(buf + start, expected, exp_len) != 0)) {
        errno = EPERM;
        return -1;
    }
    return 0;
}

static int remove_children_fd(int dir_fd, const char *skip_name) {
    int dupfd = fcntl(dir_fd, F_DUPFD_CLOEXEC, 0);
    if (dupfd < 0) return -1;
    DIR *d = fdopendir(dupfd);
    if (d == NULL) {
        int e = errno;
        close(dupfd);
        errno = e;
        return -1;
    }
    rewinddir(d);
    char **names = NULL;
    size_t len = 0;
    size_t cap = 0;
    int saved_err = 0;
    int rc = 0;
    for (;;) {
        errno = 0;
        struct dirent *ent = readdir(d);
        if (ent == NULL) {
            if (errno != 0) {
                saved_err = errno;
                rc = -1;
            }
            break;
        }
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        if (skip_name != NULL && skip_name[0] != '\0' && strcmp(ent->d_name, skip_name) == 0) continue;
        if (len == cap) {
            size_t next_cap = cap == 0 ? 16 : cap * 2;
            char **next = (char **)realloc(names, next_cap * sizeof(char *));
            if (next == NULL) {
                saved_err = ENOMEM;
                rc = -1;
                break;
            }
            names = next;
            cap = next_cap;
        }
        size_t nlen = strlen(ent->d_name) + 1;
        char *copy = (char *)malloc(nlen);
        if (copy == NULL) {
            saved_err = ENOMEM;
            rc = -1;
            break;
        }
        memcpy(copy, ent->d_name, nlen);
        names[len++] = copy;
    }
    closedir(d);

    for (size_t i = 0; rc == 0 && i < len; i++) {
        struct stat st;
        if (fstatat(dir_fd, names[i], &st, AT_SYMLINK_NOFOLLOW) != 0) {
            if (errno == ENOENT) continue;
            saved_err = errno;
            rc = -1;
            break;
        }
        if (S_ISDIR(st.st_mode)) {
            int sub_fd = openat(dir_fd, names[i], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
            if (sub_fd < 0) {
                if (errno == ENOENT) continue;
                saved_err = errno;
                rc = -1;
                break;
            }
            if (remove_children_fd(sub_fd, NULL) != 0) {
                saved_err = errno;
                close(sub_fd);
                rc = -1;
                break;
            }
            close(sub_fd);
            if (unlinkat(dir_fd, names[i], AT_REMOVEDIR) != 0 && errno != ENOENT) {
                saved_err = errno;
                rc = -1;
                break;
            }
        } else {
            if (unlinkat(dir_fd, names[i], 0) != 0 && errno != ENOENT) {
                saved_err = errno;
                rc = -1;
                break;
            }
        }
    }
    for (size_t i = 0; i < len; i++) free(names[i]);
    free(names);
    if (rc != 0) errno = saved_err;
    return rc;
}

// Flags: 1=check_dev_ino, 2=check_marker, 4=trim_marker, 8=allow_empty, 16=empty_only
int32_t mono_posix_remove_dir_fd(
    const char *parent_path,
    const char *entry_name,
    uint64_t expected_dev,
    uint64_t expected_ino,
    const char *marker_name,
    const char *expected_marker,
    uint32_t flags
) {
    if (parent_path == NULL || parent_path[0] != '/' || entry_name == NULL || entry_name[0] == '\0'
        || strcmp(entry_name, ".") == 0 || strcmp(entry_name, "..") == 0 || strchr(entry_name, '/') != NULL) {
        errno = EINVAL;
        return -1;
    }
    uid_t me = geteuid();
    int pfd = open(parent_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (pfd < 0) return -1;
    struct stat pst;
    if (fstat(pfd, &pst) != 0 || !S_ISDIR(pst.st_mode) || pst.st_uid != me) {
        int e = (errno != 0) ? errno : EPERM;
        close(pfd);
        errno = (pst.st_uid != me || !S_ISDIR(pst.st_mode)) ? EPERM : e;
        return -1;
    }
    int dfd = openat(pfd, entry_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (dfd < 0) {
        int e = errno;
        close(pfd);
        errno = e;
        return -1;
    }
    int saved_err = 0;
    int rc = -1;
    struct stat dst;
    if (fstat(dfd, &dst) != 0) {
        saved_err = errno;
        goto done;
    }
    if (!S_ISDIR(dst.st_mode) || dst.st_uid != me) {
        saved_err = EPERM;
        goto done;
    }
    if ((flags & 1u) != 0u && ((uint64_t)dst.st_dev != expected_dev || (uint64_t)dst.st_ino != expected_ino)) {
        saved_err = EPERM;
        goto done;
    }
    if ((flags & 16u) != 0u) {
        int empty = 0;
        if (dir_is_empty_fd(dfd, &empty) != 0) {
            saved_err = errno;
            goto done;
        }
        if (!empty) {
            saved_err = ENOTEMPTY;
            goto done;
        }
    } else {
        if ((flags & 2u) != 0u) {
            if (marker_name == NULL || marker_name[0] == '\0' || expected_marker == NULL) {
                saved_err = EINVAL;
                goto done;
            }
            if (verify_marker_fd(dfd, me, marker_name, expected_marker, (flags & 4u) != 0u, (flags & 8u) != 0u) != 0) {
                saved_err = errno;
                goto done;
            }
        }
        const char *skip = (marker_name != NULL && marker_name[0] != '\0') ? marker_name : NULL;
        if (remove_children_fd(dfd, skip) != 0) {
            saved_err = errno;
            goto done;
        }
        if (skip != NULL && unlinkat(dfd, skip, 0) != 0 && errno != ENOENT) {
            saved_err = errno;
            goto done;
        }
    }
    struct stat cur;
    if (fstatat(pfd, entry_name, &cur, AT_SYMLINK_NOFOLLOW) != 0) {
        saved_err = errno;
        goto done;
    }
    if (!S_ISDIR(cur.st_mode) || cur.st_dev != dst.st_dev || cur.st_ino != dst.st_ino) {
        saved_err = EPERM;
        goto done;
    }
    if (unlinkat(pfd, entry_name, AT_REMOVEDIR) != 0) {
        saved_err = errno;
        goto done;
    }
    rc = 0;

done:
    close(dfd);
    close(pfd);
    if (rc != 0) errno = saved_err;
    return rc;
}
