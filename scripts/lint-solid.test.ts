import { describe, expect, test } from "bun:test";
import { findPropsDestructuring } from "./lint-solid.ts";

const count = (source: string): number => findPropsDestructuring(source).length;

describe("lint-solid: flags props destructuring", () => {
  test("arrow component with destructured parameter", () => {
    expect(count("const Card = ({ title }) => <div>{title}</div>;")).toBe(1);
  });

  test("typed arrow component with destructured parameter", () => {
    expect(count("type P = { a: string }; export const Card = ({ a }: P) => <p>{a}</p>;")).toBe(1);
  });

  test("function declaration with destructured parameter", () => {
    expect(count("export function Card({ a, b }) { return <p>{a}{b}</p>; }")).toBe(1);
  });

  test("function expression assigned to a component", () => {
    expect(count("const Card = function ({ a }) { return <p>{a}</p>; };")).toBe(1);
  });

  test("const { x } = props inside the body", () => {
    expect(count("function Card(props) { const { title } = props; return <h1>{title}</h1>; }")).toBe(1);
  });

  test("reports line and column", () => {
    const [v] = findPropsDestructuring("\n\nconst Card = ({ a }) => <p>{a}</p>;", "x.tsx");
    expect(v).toMatchObject({ file: "x.tsx", line: 3, column: 15 });
  });
});

describe("lint-solid: allows reactive patterns", () => {
  test("props.x access", () => {
    expect(count("const Card = (props) => <div>{props.title}</div>;")).toBe(0);
  });

  test("splitProps", () => {
    expect(
      count(
        "function Card(props) { const [local, rest] = splitProps(props, ['a']); return <p {...rest}>{local.a}</p>; }",
      ),
    ).toBe(0);
  });

  test("destructuring in a non-component (camelCase) helper", () => {
    expect(count("const format = ({ a, b }) => a + b;")).toBe(0);
  });

  test("destructuring a non-props object", () => {
    expect(count("function Card(props) { const { x } = options; return <p>{props.a}{x}</p>; }")).toBe(0);
  });

  test("callback inside <For>", () => {
    expect(count("const List = (props) => <For each={props.items}>{({ id }) => <li>{id}</li>}</For>;")).toBe(0);
  });
});
