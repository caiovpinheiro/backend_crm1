import { afterEach, describe, expect, it } from "vitest";

import { productDisplayName } from "./product-brand";

const KEY = "PRODUCT_DISPLAY_NAME";
const original = process.env[KEY];

afterEach(() => {
  if (original === undefined) delete process.env[KEY];
  else process.env[KEY] = original;
});

describe("productDisplayName", () => {
  it("padrão é Bwipo", () => {
    delete process.env[KEY];
    expect(productDisplayName()).toBe("Bwipo");
  });

  it("lê PRODUCT_DISPLAY_NAME em runtime", () => {
    process.env[KEY] = "  Minha Marca ";
    expect(productDisplayName()).toBe("Minha Marca");
  });
});
