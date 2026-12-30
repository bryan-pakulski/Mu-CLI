"""Mind maps as indented outlines: the form agents read and draft.

``- `` items nest by indentation and each item is a card. Drafting over an existing map keeps
the cards that stayed under the same parent (position, size, colour) and its cross-links.
Frames are not part of the outline and always survive a redraft.
"""
from __future__ import annotations

import json
import re
import uuid
from typing import Any, Dict, List, Optional, Tuple

CARD_W, CARD_H = 200, 72
STEP_X, STEP_Y = 280, 96
ORIGIN = 80
MAX_CARDS = 500
OTHER_LINKS = "Other links:"

_ITEM = re.compile(r"^(\s*)[-*+]\s+(.*\S)\s*$")


def _load(raw: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    try:
        data = json.loads(raw or "{}")
        nodes = [n for n in data.get("nodes", [])
                 if isinstance(n, dict) and "id" in n and n.get("type") != "group"]
        ids = {n["id"] for n in nodes}
        edges = [e for e in data.get("edges", [])
                 if isinstance(e, dict) and e.get("fromNode") in ids and e.get("toNode") in ids]
    except (ValueError, TypeError, AttributeError):
        return [], []
    return nodes, edges


def _label(node: Dict[str, Any]) -> str:
    text = str(node.get("text") or node.get("file") or node.get("url") or "")
    return text.strip().replace("\n", "<br>") or "(empty)"


def _frames(raw: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """The frames of a canvas and the lines that touch them: kept as they are."""
    try:
        data = json.loads(raw or "{}")
        frames = [n for n in data.get("nodes", []) if isinstance(n, dict) and n.get("type") == "group"]
        ids = {n.get("id") for n in frames}
        return frames, [e for e in data.get("edges", [])
                        if isinstance(e, dict) and (e.get("fromNode") in ids or e.get("toNode") in ids)]
    except (ValueError, TypeError, AttributeError):
        return [], []


def _tree(nodes: list, edges: list) -> Tuple[List[Tuple[Dict[str, Any], tuple]], list]:
    """Cards in outline order with their path of labels, and the edges the tree can't show."""
    by_id = {n["id"]: n for n in nodes}
    targets = {e["toNode"] for e in edges}
    seen: set = set()
    used: set = set()
    ordered: List[Tuple[Dict[str, Any], tuple]] = []

    def visit(node_id: str, parents: tuple) -> None:
        stack = [(node_id, parents, None)]
        while stack:
            current, above, edge_index = stack.pop()
            if current in seen:
                continue
            seen.add(current)
            if edge_index is not None:
                used.add(edge_index)
            path = above + (_label(by_id[current]),)
            ordered.append((by_id[current], path))
            children = [(e["toNode"], path, i) for i, e in enumerate(edges) if e["fromNode"] == current]
            stack.extend(reversed(children))

    # Roots first, then whatever only a cycle reaches.
    for node in [n for n in nodes if n["id"] not in targets] + nodes:
        visit(node["id"], ())
    return ordered, [e for i, e in enumerate(edges) if i not in used]


def to_outline(raw: str) -> str:
    nodes, edges = _load(raw)
    if not nodes:
        return raw
    ordered, cross = _tree(nodes, edges)
    lines = ["  " * (len(path) - 1) + "- " + path[-1] for _node, path in ordered]
    if cross:
        labels = {n["id"]: _label(n) for n in nodes}
        lines += ["", OTHER_LINKS]
        lines += [f"{labels[e['fromNode']]} -> {labels[e['toNode']]}" for e in cross]
    return "\n".join(lines)


def _parse(outline: str) -> List[Tuple[str, Optional[int]]]:
    """``(label, parent index)`` per card."""
    cards: List[Tuple[str, Optional[int]]] = []
    open_items: List[Tuple[int, int]] = []  # (indent, card index)
    for line in outline.expandtabs(2).splitlines():
        if line.strip() == OTHER_LINKS:
            break
        match = _ITEM.match(line)
        if not match:
            if line.strip():
                raise ValueError(f"every line of a mind map must be a '- ' item: {line.strip()[:80]!r}")
            continue
        indent = len(match[1])
        while open_items and open_items[-1][0] >= indent:
            open_items.pop()
        cards.append((match[2], open_items[-1][1] if open_items else None))
        open_items.append((indent, len(cards) - 1))
    if not cards:
        raise ValueError("the mind map has no cards")
    if len(cards) > MAX_CARDS:
        raise ValueError(f"a mind map holds at most {MAX_CARDS} cards")
    return cards


def _arrange(cards: list) -> List[Tuple[int, int]]:
    """Left-to-right tree: leaves take one row each, a parent sits beside the middle of its own."""
    children: Dict[Optional[int], List[int]] = {}
    for index, (_label_, parent) in enumerate(cards):
        children.setdefault(parent, []).append(index)
    depth = [0] * len(cards)
    for index, (_label_, parent) in enumerate(cards):
        if parent is not None:
            depth[index] = depth[parent] + 1
    row = [0.0] * len(cards)
    leaves = 0
    for index in range(len(cards)):  # outline order is depth-first, so leaves come in row order
        if index not in children:
            row[index] = leaves
            leaves += 1
    for index in reversed(range(len(cards))):
        if index in children:
            row[index] = (row[children[index][0]] + row[children[index][-1]]) / 2
    return [(ORIGIN + depth[i] * STEP_X, ORIGIN + round(row[i] * STEP_Y)) for i in range(len(cards))]


def _free(x: int, y: int, placed: list) -> int:
    """The first height at or below ``y`` where a new card covers no other."""
    while any(abs(n["x"] - x) < CARD_W and abs(n["y"] - y) < CARD_H for n in placed):
        y += STEP_Y
    return y


def from_outline(outline: str, previous: str = "") -> str:
    """The JSON Canvas for ``outline``, keeping what it shares with ``previous``."""
    cards = _parse(outline)
    old_nodes, old_edges = _load(previous)
    ordered, cross = _tree(old_nodes, old_edges)
    old: Dict[tuple, List[Dict[str, Any]]] = {}
    for node, path in ordered:
        old.setdefault(path, []).append(node)

    paths: List[tuple] = []
    nodes: List[Optional[Dict[str, Any]]] = []
    for label, parent in cards:
        paths.append((paths[parent] if parent is not None else ()) + (label,))
        matches = old.get(paths[-1])
        nodes.append(matches.pop(0) if matches else None)

    # A card that moved to another branch is still that card (an image stays an image).
    loose: Dict[str, List[Dict[str, Any]]] = {}
    for path, matches in old.items():
        loose.setdefault(path[-1], []).extend(matches)
    for index, (label, _parent) in enumerate(cards):
        if nodes[index] is None and loose.get(label):
            nodes[index] = loose[label].pop(0)

    kept = [n for n in nodes if n is not None]
    spots = _arrange(cards)
    for index, (label, parent) in enumerate(cards):
        if nodes[index] is not None:
            continue
        x, y = spots[index]
        if kept:  # joining a map the operator arranged: sit beside the parent
            anchor = nodes[parent] if parent is not None else None
            x = anchor["x"] + anchor.get("width", CARD_W) + STEP_X - CARD_W if anchor else ORIGIN
            y = _free(x, anchor["y"] if anchor else ORIGIN, [n for n in nodes if n is not None])
        nodes[index] = {"id": uuid.uuid4().hex[:10], "type": "text", "text": label.replace("<br>", "\n"),
                        "x": x, "y": y, "width": CARD_W, "height": CARD_H}

    old_ids = {(e["fromNode"], e["toNode"]): e for e in old_edges}
    edges = []
    for index, (_label_, parent) in enumerate(cards):
        if parent is None:
            continue
        ends = (nodes[parent]["id"], nodes[index]["id"])
        edges.append(old_ids.get(ends) or {"id": uuid.uuid4().hex[:10], "fromNode": ends[0], "toNode": ends[1]})
    alive = {n["id"] for n in nodes}
    edges += [e for e in cross if e["fromNode"] in alive and e["toNode"] in alive and e not in edges]
    frames, framed = _frames(previous)
    alive |= {n["id"] for n in frames}
    edges += [e for e in framed if e.get("fromNode") in alive and e.get("toNode") in alive]
    return json.dumps({"nodes": frames + nodes, "edges": edges}, indent=2)
