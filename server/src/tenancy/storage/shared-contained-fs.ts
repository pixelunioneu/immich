import { ContainedFs } from 'src/tenancy/storage/contained-fs.js';

/**
PixelUnion: the one file access primitive of a shared API. The storage repository, the media
repository, `sendFile` and the activation check all go through this instance, so there is
one strategy in use and one place to look at when asking how files are reached.
*/
export const containedFs = new ContainedFs();
