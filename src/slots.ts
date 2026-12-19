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
 * The first slot whose stereotype agrees with the request, as Selenium Grid matches: without
 * looking inside appium:options, else a request Grid sent here is retried here at once, forever.
 */
export function matchingSlot(slots: Slot[], requested: Capabilities): Slot | undefined {
  return slots.find((slot) => differences(slot.stereotype, requested).length === 0);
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
