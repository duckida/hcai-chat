import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// The global test setup stubs Streamdown as a passthrough; this file is about
// the real parser's HTML handling, so it has to run the real component.
vi.unmock("streamdown");

import Markdown from "../Markdown";

describe("Markdown", () => {
  it("shows raw HTML tags as literal text instead of rendering them", () => {
    const { container } = render(
      <Markdown>
        {"Here is <div>hello</div> and <b>bold</b>."}
      </Markdown>,
    );

    expect(container.textContent).toContain("<div>hello</div>");
    expect(container.textContent).toContain("<b>bold</b>");
    expect(container.firstElementChild.querySelector("div")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
  });

  it("does not drop script or unknown tags from a message", () => {
    const { container } = render(
      <Markdown>
        {'Try <script>alert("hi")</script> and <unknown>kept</unknown>.'}
      </Markdown>,
    );

    expect(container.textContent).toContain('<script>alert("hi")</script>');
    expect(container.textContent).toContain("<unknown>kept</unknown>");
    expect(container.querySelector("script")).toBeNull();
  });

  it("keeps fenced and inline HTML code readable without double-escaping", () => {
    const { container } = render(
      <Markdown>
        {"```html\n<div>hi</div>\n```\n\nInline `<span>x</span>`"}
      </Markdown>,
    );

    const code = [...container.querySelectorAll("code")].map((node) =>
      node.textContent,
    );
    expect(code.some((text) => text.includes("<div>hi</div>"))).toBe(true);
    expect(code.some((text) => text.includes("<span>x</span>"))).toBe(true);
    expect(container.textContent).not.toContain("&lt;");
  });
});
