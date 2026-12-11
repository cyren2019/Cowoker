import { Module } from '@nestjs/common';
import { PLUGINS_DIR } from './paths';
import { PluginRegistry } from './plugins';

/** Loads every tool plugin manifest at startup; a bad manifest fails fast. */
@Module({
  providers: [
    {
      provide: PluginRegistry,
      useFactory: () => PluginRegistry.load(PLUGINS_DIR),
    },
  ],
  exports: [PluginRegistry],
})
export class PluginsModule {}
