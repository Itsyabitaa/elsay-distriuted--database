/**
 * Relational algebra trees and a pretty printer (S3-04, F-17).
 */
import { Region, SiteId } from "../model";

export type Node =
  | { op: "relation"; name: "USERS" | "FRIENDSHIP"; alias: string }
  | { op: "fragment"; name: string; alias: string; region: Region; site?: SiteId }
  | { op: "select"; pred: string; input: Node; srcIn?: number[] }
  | { op: "project"; attrs: string[]; input: Node }
  | { op: "join"; on: string; left: Node; right: Node }
  | { op: "union"; inputs: Node[] }
  | { op: "aggregate"; groupBy: string[]; aggs: string[]; input: Node }
  | { op: "topk"; k: number; order: string; input: Node }
  | { op: "empty"; reason: string };

export const rel = (name: "USERS" | "FRIENDSHIP", alias: string): Node => ({ op: "relation", name, alias });

function label(n: Node): string {
  switch (n.op) {
    case "relation":
      return `${n.name} ${n.alias}`;
    case "fragment":
      return `${n.name} ${n.alias}${n.site ? ` @${n.site}` : ""}`;
    case "select":
      return `σ[${n.pred}]`;
    case "project":
      return `π[${n.attrs.join(", ")}]`;
    case "join":
      return `⋈[${n.on}]`;
    case "union":
      return `∪`;
    case "aggregate":
      return `γ[${n.groupBy.join(", ")}; ${n.aggs.join(", ")}]`;
    case "topk":
      return `top-${n.k}[${n.order}]`;
    case "empty":
      return `∅ (${n.reason})`;
  }
}

export function children(n: Node): Node[] {
  switch (n.op) {
    case "select":
    case "project":
    case "aggregate":
    case "topk":
      return [n.input];
    case "join":
      return [n.left, n.right];
    case "union":
      return n.inputs;
    default:
      return [];
  }
}

/** Indented tree, one operator per line. */
export function render(n: Node, indent = ""): string {
  const lines = [indent + label(n)];
  for (const c of children(n)) lines.push(render(c, indent + "  "));
  return lines.join("\n");
}

/** Generic bottom-up rewrite. */
export function rewrite(n: Node, f: (n: Node) => Node): Node {
  let copy: Node;
  switch (n.op) {
    case "select":
    case "project":
    case "aggregate":
    case "topk":
      copy = { ...n, input: rewrite(n.input, f) };
      break;
    case "join":
      copy = { ...n, left: rewrite(n.left, f), right: rewrite(n.right, f) };
      break;
    case "union":
      copy = { ...n, inputs: n.inputs.map((c) => rewrite(c, f)) };
      break;
    default:
      copy = n;
  }
  return f(copy);
}

/**
 * Friends-of-friends with mutual-friend counts, as a global query:
 *   top-k by mutual  π[id,name,mutual] ( γ[f2.dst; count(*)] ( σ[f1.src∈S](F f1) ⋈[f1.dst=f2.src] F f2 )
 *                                        minus seed and direct friends,  ⋈ USERS )
 */
export function friendsOfFriendsTree(seeds: number[], k: number): Node {
  const seedText = seeds.length === 1 ? `f1.src = ${seeds[0]}` : `f1.src ∈ {${seeds.length} seeds}`;
  return {
    op: "topk",
    k,
    order: "mutual desc, id asc",
    input: {
      op: "project",
      attrs: ["f1.src", "u.id", "u.name", "mutual"],
      input: {
        op: "join",
        on: "f2.dst = u.id",
        left: {
          op: "select",
          pred: "f2.dst ≠ f1.src ∧ f2.dst ∉ friends(f1.src)",
          input: {
            op: "aggregate",
            groupBy: ["f1.src", "f2.dst"],
            aggs: ["count(*) as mutual"],
            input: {
              op: "join",
              on: "f1.dst = f2.src",
              left: { op: "select", pred: seedText, srcIn: seeds, input: rel("FRIENDSHIP", "f1") },
              right: rel("FRIENDSHIP", "f2"),
            },
          },
        },
        right: rel("USERS", "u"),
      },
    },
  };
}
