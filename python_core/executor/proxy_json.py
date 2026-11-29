"""Strict JSON validation and source-span edits for proxy settings."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON key")
        result[key] = value
    return result


def _invalid_constant(_value):
    raise ValueError("non-JSON numeric constant")


_DECODER = json.JSONDecoder(object_pairs_hook=_unique_object, parse_constant=_invalid_constant)
_WHITESPACE = re.compile(r"[ \t\r\n]*")


def read_object(text):
    data = _DECODER.decode(text)
    if not isinstance(data, dict):
        raise ValueError("expected a JSON object")
    return data


@dataclass(frozen=True)
class _Member:
    key: str
    start: int
    value_start: int
    end: int
    comma: int | None


def _members(text, opening):
    def skip(index):
        return _WHITESPACE.match(text, index).end()

    cursor = skip(opening + 1)
    while text[cursor] != "}":
        key, key_end = json.decoder.scanstring(text, cursor + 1)
        value_start = skip(skip(key_end) + 1)
        _, end = _DECODER.raw_decode(text, value_start)
        separator = skip(end)
        comma = separator if text[separator] == "," else None
        yield _Member(key, cursor, value_start, end, comma)
        cursor = skip(comma + 1) if comma is not None else separator


def patch_object(text, data, updates, removals=(), *, parent=None):
    """Edit one object in previously validated text, preserving untouched spans."""
    opening = _WHITESPACE.match(text).end()
    if parent is not None:
        member = next((item for item in _members(text, opening) if item.key == parent), None)
        if member is None:
            return patch_object(text, data, {parent: updates})
        opening = member.value_start
        data = data[parent]

    members = list(_members(text, opening))
    kept = [item for item in members if item.key not in removals]
    last = kept[-1] if kept else None
    changes = []
    new_values = {key: value for key, value in updates.items() if key not in data}
    for item in members:
        if item.key in removals:
            changes.append((item.start, item.end, ""))
        elif item.key in updates and (type(data[item.key]) is not type(updates[item.key])
                                      or data[item.key] != updates[item.key]):
            changes.append((item.value_start, item.end, json.dumps(updates[item.key])))
        if item.comma is not None and (item.key in removals or item == last):
            changes.append((item.comma, item.comma + 1, ""))
    if new_values:
        prefix = text[opening + 1:members[0].start] if members else ""
        # Follow the existing object's indentation when it already has members.
        spacing = prefix if "\n" in prefix or "\r" in prefix else " "
        insertion = ("," if last else "") + spacing + ("," + spacing).join(
            f"{json.dumps(key)}: {json.dumps(value)}" for key, value in new_values.items()
        )
        anchor = last.end if last else opening + 1
        changes.append((anchor, anchor, insertion))

    # Apply right to left. At a shared offset remove the old comma first.
    for start, end, replacement in sorted(changes, reverse=True):
        text = text[:start] + replacement + text[end:]
    return text
