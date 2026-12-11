import { Module } from '@nestjs/common';
import { PLUGINS_DIR } from './paths';
import { PluginRegistry } from './plugins';
import { PLUGIN_SOURCES, type PluginSources } from './tool-jobs';

/** Loads every tool plugin manifest at startup; a bad manifest fails fast. */
@Module({
  providers: [
    {
      provide: PluginRegistry,
      useFactory: () => PluginRegistry.load(PLUGINS_DIR),
    },
    {
      provide: PLUGIN_SOURCES,
      useFactory: (registry: PluginRegistry): PluginSources => ({ registry }),
      inject: [PluginRegistry],
    },
  ],
  exports: [PluginRegistry, PLUGIN_SOURCES],
})
export class PluginsModule {}
