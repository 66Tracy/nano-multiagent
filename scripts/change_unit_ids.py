#!/usr/bin/env python3
"""Manage and validate 1:1 Change Unit ID registry files under docs/changes/ids/."""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tempfile


REGISTRY_REL_DIR = PurePosixPath("docs/changes/ids")
NON_UNIT_TOP_DIRS = frozenset({"archive", "retired", "ids"})
CHANGE_TYPES = ("feat", "bugfix", "refactor", "perf", "chore")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
ALLOC_NUMBER_RE = re.compile(r"^(?:feat|bugfix|refactor|perf|docs|chore)-(\d+)(?:-|$)")
UNIT_ID_RE = re.compile(r"^(?:feat|bugfix|refactor|perf|chore)-\d+$")
UNIT_DIR_RE = re.compile(
    r"^(?P<unit_id>(?:feat|bugfix|refactor|perf|chore)-\d+)(?:-[a-z0-9][a-z0-9-]*)?$"
)


@dataclass(frozen=True)
class RegistryProblem:
    """One deterministic unit-directory or unit-ID registry validation error."""

    code: str
    path: PurePosixPath
    message: str

    def render(self) -> str:
        """Render the problem in the standard ``CODE path: message`` format."""
        return f"{self.code} {self.path}: {self.message}"


@dataclass(frozen=True)
class SyncResult:
    """Summary of changes performed by :func:`sync_unit_id_registry`."""

    created: int
    updated: int
    removed: int
    unchanged: int


@dataclass(frozen=True)
class CreateResult:
    """Outcome of atomically creating and registering a new change unit."""

    unit_id: str
    unit_dir: str
    unit_path: PurePosixPath
    registry_path: PurePosixPath


def is_git_checkout_root(repo_root: Path) -> bool:
    """Return True when ``repo_root`` itself is the top-level Git checkout root.

    Works for both primary clones (``.git`` directory) and ``git worktree``
    checkouts (``.git`` file), while avoiding climbing into an outer parent
    repository when tests run inside a temporary directory.

    Args:
        repo_root: Candidate repository root directory.

    Returns:
        True if ``git rev-parse --show-toplevel`` resolves to ``repo_root``.
    """
    resolved = repo_root.resolve()
    if not (resolved / ".git").exists():
        return False
    proc = subprocess.run(
        ["git", "-C", str(resolved), "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if proc.returncode != 0:
        return False
    top = proc.stdout.strip()
    if not top:
        return False
    try:
        return Path(top).resolve() == resolved
    except OSError:
        return False


def discover_change_paths(
    repo_root: Path, *, include_untracked: bool = False
) -> set[PurePosixPath]:
    """Discover repository-relative POSIX paths under ``docs/changes/``.

    In a real Git checkout:
      - ``include_untracked=False`` queries ``git ls-files -z -- docs/changes``
        (tracked files only, matching CI and ``docs_check.py``).
      - ``include_untracked=True`` queries
        ``git ls-files -z --cached --others --exclude-standard -- docs/changes``
        and drops deleted-on-disk entries, so newly created untracked units are
        included while ``.gitignore`` artifacts (``.DS_Store``, local evidence
        screenshots) stay excluded.

    In a non-Git synthetic directory (e.g. unit test fixtures), falls back to a
    filesystem walk that skips hidden files/directories and empty directories.

    Args:
        repo_root: Repository root directory.
        include_untracked: Whether to include untracked non-ignored files in
            Git checkouts.

    Returns:
        Set of POSIX paths relative to ``repo_root`` under ``docs/changes/``.
    """
    resolved = repo_root.resolve()
    if is_git_checkout_root(resolved):
        cmd = ["git", "-C", str(resolved), "ls-files", "-z"]
        if include_untracked:
            cmd.extend(["--cached", "--others", "--exclude-standard"])
        cmd.extend(["--", "docs/changes"])
        proc = subprocess.run(cmd, capture_output=True, check=True)
        paths: set[PurePosixPath] = set()
        for raw in proc.stdout.split(b"\0"):
            if not raw:
                continue
            rel = PurePosixPath(raw.decode("utf-8"))
            if include_untracked:
                abs_path = resolved / rel
                if not abs_path.exists() and not abs_path.is_symlink():
                    continue
            paths.add(rel)
        return paths

    changes_dir = resolved / "docs" / "changes"
    if not changes_dir.is_dir():
        return set()

    paths = set()
    for dirpath, dirnames, filenames in os.walk(changes_dir, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        current = Path(dirpath)
        for name in filenames:
            if name.startswith("."):
                continue
            full = current / name
            rel_posix = full.relative_to(resolved).as_posix()
            paths.add(PurePosixPath(rel_posix))
    return paths


def collect_unit_directories(
    paths: set[PurePosixPath],
) -> list[tuple[str, str]]:
    """Collect unique ``(scope, directory_name)`` pairs from change paths.

    Args:
        paths: Repository-relative POSIX paths (may include paths outside
            ``docs/changes/``).

    Returns:
        Sorted list of ``(scope, directory_name)`` tuples where ``scope`` is
        one of ``"active"``, ``"archive"``, or ``"retired"``.
    """
    units: set[tuple[str, str]] = set()
    for path in paths:
        parts = path.parts
        if len(parts) < 4 or parts[:2] != ("docs", "changes"):
            continue
        if parts[2] == "ids":
            continue
        if parts[2] in {"archive", "retired"}:
            if len(parts) >= 5:
                units.add((parts[2], parts[3]))
        else:
            units.add(("active", parts[2]))
    return sorted(units)


def _read_registry_entry(
    repo_root: Path, rel_path: PurePosixPath
) -> tuple[str | None, str | None, str | None]:
    """Read and validate one ``docs/changes/ids/<unit_id>.md`` file.

    Returns:
        Tuple ``(unit_id, unit_dir_value, error_message)``. When
        ``error_message`` is not ``None``, the entry is invalid.
    """
    parts = rel_path.parts
    if len(parts) != 4:
        return (
            None,
            None,
            "registry directory may only contain top-level <type>-<num>.md files",
        )
    filename = parts[3]
    if not filename.endswith(".md"):
        return (None, None, "registry file must use the <type>-<num>.md naming format")
    stem = filename[:-3]
    if UNIT_ID_RE.fullmatch(stem) is None:
        return (None, None, "registry filename stem must match <type>-<num>")

    abs_path = repo_root / rel_path
    if abs_path.is_symlink():
        return (stem, None, "registry file must be a regular file, not a symlink")
    if not abs_path.is_file():
        return (stem, None, "registry file is missing or not a regular file")
    try:
        raw_bytes = abs_path.read_bytes()
    except OSError as exc:
        return (stem, None, f"cannot read registry file: {exc}")
    try:
        raw_text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        return (stem, None, f"registry file must be valid UTF-8: {exc}")

    normalized = raw_text.replace("\r\n", "\n")
    content = normalized[:-1] if normalized.endswith("\n") else normalized
    if not content or "\n" in content or content != content.strip():
        return (
            stem,
            None,
            "registry file must contain exactly one unit directory name on a single line",
        )
    match = UNIT_DIR_RE.fullmatch(content)
    if match is None:
        return (
            stem,
            None,
            f"registry value {content!r} must match <type>-<num>[-<short-desc>]",
        )
    if match.group("unit_id") != stem:
        return (
            stem,
            None,
            f"registry value {content!r} does not belong to unit id {stem!r}",
        )
    return (stem, content, None)


def validate_unit_id_registry(
    repo_root: Path,
    *,
    tracked_paths: set[PurePosixPath] | None = None,
    include_untracked: bool = False,
) -> list[RegistryProblem]:
    """Validate Change Unit directory names, uniqueness, and 1:1 ID registry.

    Checks six deterministic error codes:
      - ``UNIT_NAME``: unit directory does not match ``<type>-<num>[-<slug>]``.
      - ``UNIT_ID_DUPLICATE``: multiple unit directories share one ``<type>-<num>``.
      - ``UNIT_ID_REGISTRY_INVALID_FILE``: unexpected, symlinked, unreadable,
        non-UTF-8, or malformed file under ``docs/changes/ids/``.
      - ``UNIT_ID_REGISTRY_MISSING``: unit exists without ``docs/changes/ids/<id>.md``.
      - ``UNIT_ID_REGISTRY_MISMATCH``: registry file content does not match the
        unique unit directory name (or collides with duplicate unit directories).
      - ``UNIT_ID_REGISTRY_ORPHAN``: registry file has no matching unit directory.

    Args:
        repo_root: Repository root directory.
        tracked_paths: Optional explicit set of repo-relative POSIX paths (used
            by ``docs_check.py`` to enforce tracked-only parity).
        include_untracked: Passed to :func:`discover_change_paths` when
            ``tracked_paths`` is None.

    Returns:
        Sorted list of :class:`RegistryProblem` items (empty when valid).
    """
    resolved = repo_root.resolve()
    paths = (
        discover_change_paths(resolved, include_untracked=include_untracked)
        if tracked_paths is None
        else tracked_paths
    )
    problems: list[RegistryProblem] = []
    by_id: dict[str, list[tuple[str, str]]] = {}

    for scope, directory in collect_unit_directories(paths):
        unit_path = (
            PurePosixPath("docs/changes") / directory
            if scope == "active"
            else PurePosixPath("docs/changes") / scope / directory
        )
        match = UNIT_DIR_RE.fullmatch(directory)
        if match is None:
            problems.append(
                RegistryProblem(
                    "UNIT_NAME",
                    unit_path,
                    "unit directory must match <type>-<id>[-<short-desc>]",
                )
            )
            continue
        by_id.setdefault(match.group("unit_id"), []).append((scope, directory))

    registry: dict[str, tuple[PurePosixPath, str]] = {}
    invalid_ids: set[str] = set()
    for path in sorted(paths):
        if len(path.parts) >= 3 and path.parts[:3] == ("docs", "changes", "ids"):
            stem, value, err = _read_registry_entry(resolved, path)
            if err is not None:
                problems.append(
                    RegistryProblem("UNIT_ID_REGISTRY_INVALID_FILE", path, err)
                )
                if stem is not None:
                    invalid_ids.add(stem)
                continue
            assert stem is not None and value is not None
            registry[stem] = (path, value)

    for unit_id, locations in sorted(by_id.items()):
        if len(locations) > 1:
            detail = ", ".join(f"{scope}:{directory}" for scope, directory in locations)
            problems.append(
                RegistryProblem(
                    "UNIT_ID_DUPLICATE",
                    PurePosixPath("docs/changes"),
                    f"{unit_id} resolves to multiple locations: {detail}",
                )
            )
            if unit_id in registry:
                reg_path, reg_value = registry[unit_id]
                problems.append(
                    RegistryProblem(
                        "UNIT_ID_REGISTRY_MISMATCH",
                        reg_path,
                        f"registry records {reg_value!r}, but {unit_id} exists in "
                        f"multiple locations ({detail})",
                    )
                )
            elif unit_id not in invalid_ids:
                problems.append(
                    RegistryProblem(
                        "UNIT_ID_REGISTRY_MISSING",
                        REGISTRY_REL_DIR / f"{unit_id}.md",
                        f"missing unit-id registry file for {unit_id}; deduplicate "
                        "the unit directories then run "
                        "'python3 scripts/change_unit_ids.py sync'",
                    )
                )
            continue

        scope, directory = locations[0]
        if unit_id in invalid_ids:
            continue
        if unit_id not in registry:
            problems.append(
                RegistryProblem(
                    "UNIT_ID_REGISTRY_MISSING",
                    REGISTRY_REL_DIR / f"{unit_id}.md",
                    f"missing unit-id registry file for {scope}:{directory}; run "
                    "'python3 scripts/change_unit_ids.py sync'",
                )
            )
            continue
        reg_path, reg_value = registry[unit_id]
        if reg_value != directory:
            problems.append(
                RegistryProblem(
                    "UNIT_ID_REGISTRY_MISMATCH",
                    reg_path,
                    f"registry records {reg_value!r}, expected {directory!r}; run "
                    "'python3 scripts/change_unit_ids.py sync'",
                )
            )

    for unit_id, (reg_path, reg_value) in sorted(registry.items()):
        if unit_id not in by_id:
            problems.append(
                RegistryProblem(
                    "UNIT_ID_REGISTRY_ORPHAN",
                    reg_path,
                    f"orphan unit-id registry file for absent unit {reg_value!r}; "
                    "remove it or run 'python3 scripts/change_unit_ids.py sync'",
                )
            )

    return sorted(
        problems,
        key=lambda problem: (str(problem.path), problem.code, problem.message),
    )


def _extract_unit_dir_name(unit_ref: str) -> str:
    cleaned = unit_ref.strip().replace("\\", "/").rstrip("/")
    if not cleaned:
        raise ValueError("unit reference cannot be empty")
    rel = PurePosixPath(cleaned)
    parts = rel.parts
    if parts[:3] == ("docs", "changes", "ids"):
        raise ValueError(f"invalid unit path under registry directory: {unit_ref!r}")
    if len(parts) == 1:
        unit_dir = parts[0]
    elif len(parts) == 3 and parts[:2] == ("docs", "changes"):
        if parts[2] in NON_UNIT_TOP_DIRS:
            raise ValueError(f"invalid unit directory path: {unit_ref!r}")
        unit_dir = parts[2]
    elif (
        len(parts) == 4
        and parts[:2] == ("docs", "changes")
        and parts[2] in {"archive", "retired"}
    ):
        unit_dir = parts[3]
    else:
        raise ValueError(
            "expected <unit-dir>, docs/changes/<unit-dir>, or "
            f"docs/changes/{{archive,retired}}/<unit-dir>; got {unit_ref!r}"
        )
    if UNIT_DIR_RE.fullmatch(unit_dir) is None:
        raise ValueError(
            f"unit directory {unit_dir!r} must match <type>-<num>[-<short-desc>]"
        )
    return unit_dir


def register_unit_id(repo_root: Path, unit_ref: str) -> PurePosixPath:
    """Create or verify ``docs/changes/ids/<unit_id>.md`` for one unit.

    Refuses to overwrite an existing registry file pointing to a different unit
    directory, and refuses when ``<unit_id>`` already resolves to multiple unit
    directories across ``active`` / ``archive`` / ``retired``.

    Args:
        repo_root: Repository root directory.
        unit_ref: Unit directory name or repo-relative path to the unit.

    Returns:
        Repository-relative POSIX path of the written/verified registry file.

    Raises:
        ValueError: If ``unit_ref`` is invalid, absent, duplicated, or collides
            with an existing registry entry for another unit.
    """
    resolved = repo_root.resolve()
    unit_dir = _extract_unit_dir_name(unit_ref)
    match = UNIT_DIR_RE.fullmatch(unit_dir)
    assert match is not None
    unit_id = match.group("unit_id")

    paths = discover_change_paths(resolved, include_untracked=True)
    discovered = [
        (scope, directory)
        for scope, directory in collect_unit_directories(paths)
        if (m := UNIT_DIR_RE.fullmatch(directory)) is not None
        and m.group("unit_id") == unit_id
    ]
    # Only when no tracked/unignored unit files exist for this unit_id, accept a
    # freshly created empty unit directory before its first file is written.
    # Never treat a non-empty directory whose contents were filtered out by
    # .gitignore (e.g. leftover archive evidence/*.png) as an active unit.
    if not discovered:
        for scope, parent in (
            ("active", resolved / "docs/changes"),
            ("archive", resolved / "docs/changes/archive"),
            ("retired", resolved / "docs/changes/retired"),
        ):
            if not parent.is_dir():
                continue
            for child in sorted(parent.iterdir()):
                if not child.is_dir() or child.name in NON_UNIT_TOP_DIRS:
                    continue
                if any(child.iterdir()):
                    continue
                m = UNIT_DIR_RE.fullmatch(child.name)
                if m is not None and m.group("unit_id") == unit_id:
                    pair = (scope, child.name)
                    if pair not in discovered:
                        discovered.append(pair)

    if not discovered:
        raise ValueError(
            f"unit directory {unit_dir!r} does not exist under docs/changes/"
        )
    if len(discovered) > 1:
        detail = ", ".join(f"{scope}:{directory}" for scope, directory in discovered)
        raise ValueError(
            f"unit id {unit_id} exists in multiple locations: {detail}; "
            "resolve duplicates before registering"
        )
    actual_scope, actual_dir = discovered[0]
    if actual_dir != unit_dir:
        raise ValueError(
            f"unit id {unit_id} already belongs to {actual_scope}:{actual_dir}, "
            f"cannot register {unit_dir!r}"
        )

    reg_rel = REGISTRY_REL_DIR / f"{unit_id}.md"
    reg_abs = resolved / reg_rel
    if reg_abs.exists() or reg_abs.is_symlink():
        _, existing_value, err = _read_registry_entry(resolved, reg_rel)
        if err is not None:
            raise ValueError(f"existing registry file {reg_rel} is invalid: {err}")
        if existing_value != unit_dir:
            raise ValueError(
                f"unit id {unit_id} is already registered to {existing_value!r} "
                f"at {reg_rel}; refusing to overwrite with {unit_dir!r}"
            )
        return reg_rel

    reg_abs.parent.mkdir(parents=True, exist_ok=True)
    with reg_abs.open("w", encoding="utf-8", newline="\n") as handle:
        handle.write(f"{unit_dir}\n")
    return reg_rel


def sync_unit_id_registry(repo_root: Path) -> SyncResult:
    """Synchronize ``docs/changes/ids/*.md`` to match all change unit directories.

    Refuses to modify any files when duplicate unit IDs or invalid unit
    directory names exist.

    Args:
        repo_root: Repository root directory.

    Returns:
        :class:`SyncResult` counts of created, updated, removed, and unchanged
        registry files.

    Raises:
        ValueError: If any ``UNIT_NAME`` or ``UNIT_ID_DUPLICATE`` errors exist.
    """
    resolved = repo_root.resolve()
    paths = discover_change_paths(resolved, include_untracked=True)

    expected: dict[str, str] = {}
    blocking: list[str] = []
    seen_locations: dict[str, list[str]] = {}
    for scope, directory in collect_unit_directories(paths):
        match = UNIT_DIR_RE.fullmatch(directory)
        if match is None:
            blocking.append(f"UNIT_NAME {scope}:{directory}")
            continue
        unit_id = match.group("unit_id")
        seen_locations.setdefault(unit_id, []).append(f"{scope}:{directory}")
        expected[unit_id] = directory

    for unit_id, locs in sorted(seen_locations.items()):
        if len(locs) > 1:
            blocking.append(f"UNIT_ID_DUPLICATE {unit_id}: {', '.join(locs)}")

    if blocking:
        raise ValueError(
            "Cannot sync unit-id registry while directory errors exist:\n"
            + "\n".join(f"  - {item}" for item in blocking)
        )

    reg_dir = resolved / REGISTRY_REL_DIR
    reg_dir.mkdir(parents=True, exist_ok=True)

    created = updated = removed = unchanged = 0
    for unit_id, directory in sorted(expected.items()):
        target = reg_dir / f"{unit_id}.md"
        desired = f"{directory}\n"
        if target.exists() and not target.is_symlink() and target.is_file():
            try:
                current = target.read_bytes().decode("utf-8")
            except (OSError, UnicodeDecodeError):
                current = None
            if current == desired:
                unchanged += 1
                continue
            updated += 1
        else:
            if target.is_symlink():
                target.unlink()
            created += 1
        with target.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(desired)

    expected_filenames = {f"{unit_id}.md" for unit_id in expected}
    for path in sorted(paths):
        if len(path.parts) >= 3 and path.parts[:3] == ("docs", "changes", "ids"):
            if len(path.parts) == 4 and path.parts[3] in expected_filenames:
                continue
            abs_path = resolved / path
            if abs_path.is_file() or abs_path.is_symlink():
                abs_path.unlink()
                removed += 1

    return SyncResult(
        created=created,
        updated=updated,
        removed=removed,
        unchanged=unchanged,
    )


@contextmanager
def _allocation_lock(path: Path):
    """Serialize unit ID reservations across concurrent worktrees and processes."""
    with path.open("a+b") as lock:
        if os.name == "nt":
            import msvcrt

            if lock.seek(0, os.SEEK_END) == 0:
                lock.write(b"0")
                lock.flush()
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        yield


def _existing_allocated_numbers(changes_dir: Path) -> set[int]:
    """Collect unit numbers from active, archive, retired, and ids/ entries."""
    numbers: set[int] = set()
    for parent in (changes_dir, changes_dir / "archive", changes_dir / "retired"):
        if not parent.is_dir():
            continue
        for child in parent.iterdir():
            if not child.is_dir() or child.name in NON_UNIT_TOP_DIRS:
                continue
            match = ALLOC_NUMBER_RE.match(child.name)
            if match:
                numbers.add(int(match.group(1)))
    ids_dir = changes_dir / "ids"
    if ids_dir.is_dir():
        for child in ids_dir.iterdir():
            if child.is_file() and child.name.endswith(".md"):
                match = ALLOC_NUMBER_RE.match(child.name[:-3])
                if match:
                    numbers.add(int(match.group(1)))
    return numbers


def _default_state_dir(repo_root: Path) -> Path:
    """Return the clone-shared reservation state dir matching next_unit_id.py."""
    proc = subprocess.run(
        [
            "git",
            "-C",
            str(repo_root),
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        detail = proc.stderr.strip() or "not inside a Git repository"
        raise ValueError(detail)
    return Path(proc.stdout.strip()) / "nano-multiagent" / "change-unit-ids"


def _write_last_reservation(counter_path: Path, number: int) -> None:
    with tempfile.NamedTemporaryFile(
        "w",
        encoding="utf-8",
        newline="\n",
        dir=counter_path.parent,
        prefix=f".{counter_path.name}.",
        delete=False,
    ) as temporary:
        temporary.write(f"{number}\n")
        temporary.flush()
        os.fsync(temporary.fileno())
        temporary_path = Path(temporary.name)
    os.replace(temporary_path, counter_path)


def create_change_unit(
    repo_root: Path,
    change_type: str,
    slug: str,
    *,
    state_dir: Path | None = None,
) -> CreateResult:
    """Atomically allocate a new unit ID, create its folder, and write its ID registry.

    Shares the exact ``<git-common-dir>/nano-multiagent/change-unit-ids`` lock
    and counter protocol with ``dev-workflow-skills`` ``next_unit_id.py`` so
    concurrent worktrees cannot collide even across mixed invocations.

    Args:
        repo_root: Repository root directory.
        change_type: One of ``feat``, ``bugfix``, ``refactor``, ``perf``, ``chore``.
        slug: Lowercase ASCII kebab-case short description.
        state_dir: Optional override for the shared reservation state directory.

    Returns:
        :class:`CreateResult` with allocated unit ID, directory, and registry path.

    Raises:
        ValueError: If ``change_type`` or ``slug`` is invalid, state is corrupt,
            or the target directory/registry file unexpectedly already exists.
    """
    if change_type not in CHANGE_TYPES:
        raise ValueError(
            f"unsupported change type {change_type!r}; expected one of {CHANGE_TYPES}"
        )
    cleaned_slug = slug.strip()
    if SLUG_RE.fullmatch(cleaned_slug) is None:
        raise ValueError(
            f"invalid unit slug {slug!r}; expected lowercase ASCII kebab-case "
            "matching ^[a-z0-9][a-z0-9-]*$"
        )

    resolved = repo_root.resolve()
    changes_dir = resolved / "docs" / "changes"
    changes_dir.mkdir(parents=True, exist_ok=True)
    effective_state_dir = (
        state_dir.resolve() if state_dir is not None else _default_state_dir(resolved)
    )
    effective_state_dir.mkdir(parents=True, exist_ok=True)
    lock_path = effective_state_dir / "allocation.lock"
    counter_path = effective_state_dir / "last-number"

    with _allocation_lock(lock_path):
        last_reserved = 0
        if counter_path.exists():
            raw = counter_path.read_text(encoding="utf-8").strip()
            if not raw.isdecimal():
                raise ValueError(f"invalid reservation state: {counter_path}")
            last_reserved = int(raw)

        next_number = (
            max(max(_existing_allocated_numbers(changes_dir), default=0), last_reserved)
            + 1
        )
        unit_id = f"{change_type}-{next_number}"
        unit_dir = f"{unit_id}-{cleaned_slug}"
        unit_rel = PurePosixPath("docs/changes") / unit_dir
        reg_rel = REGISTRY_REL_DIR / f"{unit_id}.md"
        unit_abs = resolved / unit_rel
        reg_abs = resolved / reg_rel
        if unit_abs.exists() or reg_abs.exists() or reg_abs.is_symlink():
            raise ValueError(
                f"target unit or registry already exists for {unit_id}: "
                f"{unit_rel} / {reg_rel}"
            )

        _write_last_reservation(counter_path, next_number)
        unit_abs.mkdir(parents=True, exist_ok=False)
        reg_abs.parent.mkdir(parents=True, exist_ok=True)
        with reg_abs.open("w", encoding="utf-8", newline="\n") as handle:
            handle.write(f"{unit_dir}\n")

    return CreateResult(
        unit_id=unit_id,
        unit_dir=unit_dir,
        unit_path=unit_rel,
        registry_path=reg_rel,
    )


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Create, check, register, or sync docs/changes/ids/<unit-id>.md files."
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Repository root directory (defaults to checkout containing this script).",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    new_cmd = sub.add_parser(
        "new",
        help="Atomically allocate the next unit ID, create docs/changes/<unit>/, and write its ID registry.",
    )
    new_cmd.add_argument("change_type", choices=CHANGE_TYPES)
    new_cmd.add_argument("slug", help="Lowercase ASCII kebab-case short description.")
    new_cmd.add_argument(
        "--state-dir",
        type=Path,
        default=None,
        help="Optional override for the clone-shared reservation state directory.",
    )
    new_cmd.add_argument(
        "--json",
        action="store_true",
        dest="as_json",
        help="Emit structured JSON with unit_id, unit_dir, unit_path, and registry_path.",
    )

    check_cmd = sub.add_parser("check", help="Validate 1:1 unit-id registry invariant.")
    check_cmd.add_argument(
        "--tracked-only",
        action="store_true",
        help="Inspect only git-tracked files under docs/changes/ (matches CI).",
    )

    sub.add_parser(
        "sync",
        help="Generate/update docs/changes/ids/*.md for all change units and prune orphans.",
    )

    reg_cmd = sub.add_parser(
        "register",
        help="Register one change unit without overwriting conflicting IDs.",
    )
    reg_cmd.add_argument(
        "unit",
        help="Unit directory name or repo-relative path under docs/changes/.",
    )

    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    """CLI entry point for Change Unit ID registry operations."""
    args = _parse_args(argv)
    repo_root = args.repo_root.resolve()

    if args.command == "new":
        try:
            created = create_change_unit(
                repo_root,
                args.change_type,
                args.slug,
                state_dir=args.state_dir,
            )
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 1
        if args.as_json:
            print(
                json.dumps(
                    {
                        "unit_id": created.unit_id,
                        "unit_dir": created.unit_dir,
                        "unit_path": str(created.unit_path),
                        "registry_path": str(created.registry_path),
                    },
                    ensure_ascii=False,
                )
            )
        else:
            print(f"created {created.unit_path} and registered {created.registry_path}")
        return 0

    if args.command == "check":
        problems = validate_unit_id_registry(
            repo_root, include_untracked=not args.tracked_only
        )
        if problems:
            print(
                f"change unit id registry failed: {len(problems)} problem(s)",
                file=sys.stderr,
            )
            for problem in problems:
                print(problem.render(), file=sys.stderr)
            return 1
        unit_count = len(
            collect_unit_directories(
                discover_change_paths(
                    repo_root, include_untracked=not args.tracked_only
                )
            )
        )
        print(f"change unit id registry passed: {unit_count} unit(s) verified")
        return 0

    if args.command == "register":
        try:
            reg_path = register_unit_id(repo_root, args.unit)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 1
        print(f"registered {reg_path}")
        return 0

    if args.command == "sync":
        try:
            result = sync_unit_id_registry(repo_root)
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 1
        print(
            "synced docs/changes/ids: "
            f"created={result.created}, updated={result.updated}, "
            f"removed={result.removed}, unchanged={result.unchanged}"
        )
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
