import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  addTransactionalDataSource,
  deleteDataSourceByName,
} from 'typeorm-transactional';

import { ConfigModule } from '@/core/config/config.module';
import { ConfigService } from '@/core/config/config.service';

@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',

        host: config.get('POSTGRES_HOST'),
        port: Number(config.get('POSTGRES_PORT')),
        username: config.get('POSTGRES_USER'),
        password: config.get('POSTGRES_PASSWORD'),
        database: config.get('POSTGRES_DB'),

        entities: [__dirname + '/../../**/*.entity{.ts,.js}'],
        autoLoadEntities: true,

        migrationsTableName: 'migrations',
        migrations: [__dirname + '/../../database/migrations/*-*{.ts,.js}'],
        migrationsRun: String(config.get('POSTGRES_MIGRATIONS_RUN')) === 'true',

        synchronize: String(config.get('POSTGRES_SYNCHRONIZE')) === 'true',
        logging: String(config.get('POSTGRES_LOGGING')) === 'true',
      }),
      // Not `async`: nothing here awaits. The contract is still a Promise, so a failure is a
      // rejection (as before), not a synchronous throw.
      dataSourceFactory(options) {
        if (!options) {
          return Promise.reject(new Error('Invalid options passed'));
        }

        deleteDataSourceByName('default');

        return Promise.resolve(
          addTransactionalDataSource(new DataSource(options)),
        );
      },
    }),
  ],
  exports: [TypeOrmModule],
})
export class DatabaseModule {}
