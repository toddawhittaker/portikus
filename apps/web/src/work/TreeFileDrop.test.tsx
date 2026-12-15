/**
 * A tree file dragged onto a pane edge (SPEC.md §9.3). The browser takes a
 * drop only when the last drag event it sent was cancelled, and the first
 * event after the element under the pointer changes is a dragenter, not a
 * dragover, so both must be cancelled over a pane edge.
 */
import { DndContext, useDroppable } from "@dnd-kit/core";
import type { ProjectLayout } from "@portikus/contracts";
import { cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { setDraggedTreeNodes } from "../files/treeDrag.js";
import { TREE_DRAG_TYPE } from "../files/useTreeDragAndDrop.js";
import type { MoveIntoTarget } from "./moveInto.js";
import { TreeFileDrop } from "./TreeFileDrop.js";

const layout: ProjectLayout = {
	tabs: [{ id: "a", root: { type: "leaf", terminalId: "t1" } }],
};

function Pane() {
	const { setNodeRef } = useDroppable({ id: "t1", data: { paneId: "t1" } });
	return (
		<section
			ref={(node) => {
				setNodeRef(node);
				if (node) {
					node.getBoundingClientRect = () =>
						({ left: 0, top: 0, width: 200, height: 100 }) as DOMRect;
				}
			}}
		>
			<div data-testid="inside" />
		</section>
	);
}

function Area(props: {
	onTarget: (target: MoveIntoTarget | null) => void;
	onDrop: (paths: string[], target: MoveIntoTarget) => void;
}) {
	const area = useRef<HTMLDivElement>(null);
	return (
		<DndContext>
			<TreeFileDrop area={area} layout={layout} {...props} />
			<div ref={area}>
				<Pane />
			</div>
		</DndContext>
	);
}

/** Send a drag event of `type` at (x, y); true when something cancelled it. */
function send(element: Element, type: string, x: number, y: number, types: string[]) {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.assign(event, {
		clientX: x,
		clientY: y,
		dataTransfer: { types, dropEffect: "" },
	});
	element.dispatchEvent(event);
	return event.defaultPrevented;
}

afterEach(() => {
	cleanup();
	setDraggedTreeNodes([]);
});

test("a dragenter over a pane edge is cancelled, so the browser keeps the drop", () => {
	const onTarget = vi.fn();
	render(<Area onTarget={onTarget} onDrop={vi.fn()} />);
	setDraggedTreeNodes([{ path: "notes.md", name: "notes.md", isDir: false }]);
	const inside = screen.getByTestId("inside");

	expect(send(inside, "dragenter", 195, 50, [TREE_DRAG_TYPE])).toBe(true);
	expect(onTarget).toHaveBeenLastCalledWith({
		tabId: "a",
		paneId: "t1",
		edge: "right",
	});
	expect(send(inside, "dragover", 195, 50, [TREE_DRAG_TYPE])).toBe(true);
});

test("a drop after the dragenter opens the file at that edge", () => {
	const onDrop = vi.fn();
	render(<Area onTarget={vi.fn()} onDrop={onDrop} />);
	setDraggedTreeNodes([{ path: "notes.md", name: "notes.md", isDir: false }]);
	const inside = screen.getByTestId("inside");

	send(inside, "dragenter", 100, 97, [TREE_DRAG_TYPE]);
	expect(send(inside, "drop", 100, 97, [TREE_DRAG_TYPE])).toBe(true);
	expect(onDrop).toHaveBeenCalledWith(["notes.md"], {
		tabId: "a",
		paneId: "t1",
		edge: "bottom",
	});
});

test("a dragenter the pane cannot take is left alone", () => {
	render(<Area onTarget={vi.fn()} onDrop={vi.fn()} />);
	const inside = screen.getByTestId("inside");
	setDraggedTreeNodes([{ path: "lib", name: "lib", isDir: true }]);
	// A folder, the swap zone, and a drag that is not from the tree.
	expect(send(inside, "dragenter", 195, 50, [TREE_DRAG_TYPE])).toBe(false);
	setDraggedTreeNodes([{ path: "notes.md", name: "notes.md", isDir: false }]);
	expect(send(inside, "dragenter", 100, 50, [TREE_DRAG_TYPE])).toBe(false);
	expect(send(inside, "dragenter", 195, 50, ["Files"])).toBe(false);
});
