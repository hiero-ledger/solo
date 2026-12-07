// SPDX-License-Identifier: Apache-2.0

import {
  color,
  type ListrBaseClassOptions,
  type ListrLogger,
  type ListrRendererValue,
  type LoggerFormat,
  PRESET_TIMER,
  type PresetTimer,
} from 'listr2';
import {type AnyListrContext} from '../../types/aliases.js';
import {SOLO_SILENT_MODE} from '../constants.js';
import {SoloListrRenderer} from './solo-listr-renderer.js';

/** Timing and color options shared by the task renderers. */
export const LISTR_DEFAULT_RENDERER_TIMER_OPTION: PresetTimer = {
  ...PRESET_TIMER,
  condition: (duration: number): boolean => duration > 100,
  format: (duration: number): LoggerFormat => {
    if (duration > 30_000) {
      return color.red;
    }

    return color.green;
  },
};

export const LISTR_DEFAULT_RENDERER_OPTION: {
  collapseSubtasks: boolean;
  timer: PresetTimer;
  logger?: ListrLogger;
  persistentOutput: boolean;
  clearOutput: boolean;
  collapseErrors: boolean;
  showErrorMessage: boolean;
  formatOutput: 'wrap' | 'truncate';
} = {
  collapseSubtasks: false,
  timer: LISTR_DEFAULT_RENDERER_TIMER_OPTION,
  persistentOutput: true,
  clearOutput: false,
  collapseErrors: false,
  showErrorMessage: false,
  formatOutput: 'wrap',
};

export const LISTR_DEFAULT_RENDERER_COLLAPSABLE_OPTIONS: typeof LISTR_DEFAULT_RENDERER_OPTION = {
  collapseSubtasks: true,
  timer: LISTR_DEFAULT_RENDERER_TIMER_OPTION,
  persistentOutput: true,
  clearOutput: false,
  collapseErrors: false,
  showErrorMessage: false,
  formatOutput: 'wrap',
};

export const LISTR_DEFAULT_OPTIONS: {
  DEFAULT: ListrBaseClassOptions<AnyListrContext, ListrRendererValue>;
  WITH_CONCURRENCY: ListrBaseClassOptions<AnyListrContext, ListrRendererValue>;
  WITH_CONCURRENCY_COLLAPSABLE: ListrBaseClassOptions<AnyListrContext, ListrRendererValue>;
} = {
  DEFAULT: {
    renderer: SOLO_SILENT_MODE ? 'silent' : SoloListrRenderer,
    concurrent: false,
    rendererOptions: LISTR_DEFAULT_RENDERER_OPTION,
    fallbackRendererOptions: {
      timer: LISTR_DEFAULT_RENDERER_TIMER_OPTION,
    },
  },
  WITH_CONCURRENCY: {
    renderer: SOLO_SILENT_MODE ? 'silent' : SoloListrRenderer,
    concurrent: true,
    rendererOptions: LISTR_DEFAULT_RENDERER_OPTION,
    fallbackRendererOptions: {
      timer: LISTR_DEFAULT_RENDERER_TIMER_OPTION,
    },
  },
  WITH_CONCURRENCY_COLLAPSABLE: {
    renderer: SOLO_SILENT_MODE ? 'silent' : SoloListrRenderer,
    concurrent: true,
    rendererOptions: LISTR_DEFAULT_RENDERER_COLLAPSABLE_OPTIONS,
    fallbackRendererOptions: {
      timer: LISTR_DEFAULT_RENDERER_TIMER_OPTION,
    },
  },
};
