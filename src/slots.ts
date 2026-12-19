import { promoteAppiumOptionsForObject } from '@appium/base-driver';
import { util } from '@appium/support';
import { isDeepStrictEqual } from 'node:util';
import type { Capabilities, Slot } from './types.js';

/**
 * What the node adds to each request for a slot: the slot's capabilities, and the stereotype's
 * platformName.
 */
export function slotCapabilities(
  stereotype: Capabilities,
  capabilities: Capabilities
): Capabilities {
  // Appium needs platformName, and Selenium Grid lets a request leave it out.
  const { platformName } = stereotype;
  return platformName == null ? capabilities : { platformName, ...capabilities };
}

const APP_CAPABILITIES = ['appium:app', 'appium:appPackage', 'appium:bundleId'];

/**
 * The first slot whose stereotype agrees with the request, with appium:options unpacked.
 * Selenium Grid matches the same way, but doesn't look inside appium:options.
 */
export function matchingSlot(slots: Slot[], requested: Capabilities): Slot | undefined {
  const request = unpacked(requested);
  return slots.find((slot) => differences(slot.stereotype, request).length === 0);
}

/** Selenium Grid matches these with its own rules, such as platform families. */
const GRID_MATCHED = ['browserName', 'browserVersion', 'platformName'];

/** Stereotype capabilities that the request sets to another value. */
function differences(stereotype: Capabilities, request: Capabilities): string[] {
  const browserName = request['browserName'];
  const names = Object.keys(stereotype).filter(
    (name) =>
      name in request &&
      !GRID_MATCHED.includes(name) &&
      !name.toLowerCase().includes('options') &&
      !same(stereotype[name], request[name])
  );

  if (browserName && !hasApp(request) && !same(stereotype['browserName'], browserName)) {
    names.unshift('browserName');
  }

  return names;
}

/** The request with appium:options unpacked as Appium does; as is when Appium would reject it. */
function unpacked(requested: Capabilities): Capabilities {
  try {
    return promoteAppiumOptionsForObject({ ...requested });
  } catch {
    return requested;
  }
}

/** As Selenium Grid: a requested string matches the offered value as text, without case. */
function same(offered: unknown, requested: unknown): boolean {
  return typeof requested === 'string' && offered != null
    ? String(offered).toLowerCase() === requested.toLowerCase()
    : isDeepStrictEqual(offered, requested);
}

/** The request wins; options objects merge one level deep, joining `args` and `extensions`. */
export function withSlotCapabilities(own: Capabilities, requested: Capabilities): Capabilities {
  const slot: Capabilities = promoteAppiumOptionsForObject(own);
  const request: Capabilities = promoteAppiumOptionsForObject(requested);
  const merged: Capabilities = { ...slot, ...request };
  for (const [name, value] of Object.entries(request)) {
    const base = slot[name];
    if (util.isPlainObject(base) && util.isPlainObject(value)) {
      const options: Record<string, unknown> = { ...base, ...value };
      for (const list of ['args', 'extensions']) {
        if (Array.isArray(base[list]) && Array.isArray(value[list])) {
          options[list] = [...base[list], ...value[list]];
        }
      }

      merged[name] = options;
    }
  }

  return merged;
}

function hasApp(capabilities: Capabilities): boolean {
  return APP_CAPABILITIES.some((name) => capabilities[name] != null && capabilities[name] !== '');
}
