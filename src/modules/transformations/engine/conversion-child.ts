import { startChild } from './child-runtime';
import { loadTransformer } from './transformer-loader';

/** Entry point of the child process. ConversionRunner forks this file; nothing imports it. */
startChild(loadTransformer);
