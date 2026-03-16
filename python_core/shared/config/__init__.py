"""Constants and config normalization. Shared by client and executor."""

from .constants import (
    CONFIG_FILE,
    DEFAULT_ALLOWED_COMMANDS,
    DEFAULT_REMOTE_BASE_URL,
    DEFAULT_RUNTIME_HOST,
    DEFAULT_RUNTIME_PORT,
    DEFAULT_SENSITIVE_COMMAND_RULES,
    DEFAULT_WORKSPACE_ROOT,
    SESSION_FILE,
    normalize_allowed_commands,
    normalize_sensitive_rules,
    normalize_workspace_root_for_platform,
)
from .errors import RuntimeErrorResponse
