// `drive:` declarations of three real kinds of app (docs/app-manifest.md, "Files in Drive"): Nextcloud (WebDAV),
// Immich (photos from its JSON API) and Paperless-ngx (documents from its JSON API). Shared by the format and Drive
// specs; the Market's own manifests are the reference, these follow them.

export const nextcloudAuth = { id: 'own', principal: 'user', scheme: 'basic', provision: 'setup', check: '/ocs/v2.php/cloud/user?format=json' };
export const nextcloudDrive = {
  auth: 'own',
  view: 'files',
  webdav: {
    path: '/remote.php/dav/files/${vault.user}',
    user: '${vault.user}',
    write: true,
    open: '/apps/files/files?dir={dir}',
  },
};

export const immichAuth = { id: 'own', principal: 'user', scheme: 'header:x-api-key', provision: 'setup', check: '/api/users/me' };
export const immichDrive = {
  auth: 'own',
  name: 'Photos',
  view: 'photos',
  tree: [
    {
      folder: 'All photos',
      files: {
        path: '/api/search/metadata',
        method: 'POST',
        body: { size: 250, order: 'desc', withExif: true },
        items: 'assets.items',
        id: 'id',
        name: 'originalFileName',
        changed: 'fileModifiedAt',
        taken: 'localDateTime',
        size: 'exifInfo.fileSizeInByte',
        type: 'originalMimeType',
        page: { param: 'page', start: 1, in: 'body' },
        download: '/api/assets/{id}/original',
        thumbnail: '/api/assets/{id}/thumbnail',
        thumbnail_query: { size: 'thumbnail' },
        open: '/photos/{id}',
        delete: { method: 'DELETE', path: '/api/assets', body: { ids: ['{id}'] } },
      },
      upload: {
        path: '/api/assets',
        field: 'assetData',
        form: { deviceAssetId: 'drive-${file.name}-${file.size}', deviceId: 'youeye-drive', fileCreatedAt: '${file.changed}', fileModifiedAt: '${file.changed}' },
        types: ['image/*', 'video/*'],
      },
    },
    {
      folder: 'Albums',
      each: { path: '/api/albums', items: '$', id: 'id', name: 'albumName', changed: 'updatedAt', open: '/albums/{id}' },
      files: {
        path: '/api/albums/{id}',
        items: 'assets',
        id: 'id',
        name: 'originalFileName',
        changed: 'fileModifiedAt',
        taken: 'localDateTime',
        size: 'exifInfo.fileSizeInByte',
        type: 'originalMimeType',
        download: '/api/assets/{id}/original',
        thumbnail: '/api/assets/{id}/thumbnail',
        thumbnail_query: { size: 'thumbnail' },
        open: '/photos/{id}',
      },
    },
  ],
};

export const paperlessAuth = { id: 'own', principal: 'user', scheme: 'token', provision: 'setup', check: '/api/profile/' };
const paperlessFiles = {
  items: 'results',
  id: 'id',
  name: 'original_file_name',
  title: 'title',
  changed: 'modified',
  taken: 'created',
  tags: 'tags',
  tag_names: { path: '/api/tags/', query: { page_size: '100' }, items: 'results', id: 'id', name: 'name', next: 'next' },
  next: 'next',
  download: '/api/documents/{id}/download/',
  download_query: { original: 'true' },
  thumbnail: '/api/documents/{id}/thumb/',
  open: '/documents/{id}/details',
  delete: { path: '/api/documents/{id}/' },
};
export const paperlessDrive = {
  auth: 'own',
  view: 'documents',
  tree: [
    {
      folder: 'All documents',
      files: { path: '/api/documents/', query: { page_size: '100', ordering: '-created' }, ...paperlessFiles },
      upload: { path: '/api/documents/post_document/', field: 'document', form: { title: '${file.name}' }, types: ['application/pdf', 'image/*', 'text/plain'] },
    },
    {
      folder: 'By tag',
      each: { path: '/api/tags/', query: { page_size: '100' }, items: 'results', id: 'id', name: 'name', next: 'next' },
      files: { path: '/api/documents/', query: { page_size: '100', tags__id__all: '{id}' }, ...paperlessFiles },
    },
  ],
};

/** The api-user setup file the three use in these specs (a stand-in: it makes and keeps a key). */
export const apiUserSetup = {
  'setup/api-user.yaml': {
    schema: 'youeye.setup.v1',
    for: 'api-user',
    steps: [
      { http: { method: 'POST', path: '/api/keys', body: { owner: '${person.sub}' }, save: { made: 'secret', who: 'user' } } },
      { keep: { into: 'vault', name: 'key', value: '${vars.made}' } },
      { keep: { into: 'vault', name: 'user', value: '${vars.who}' } },
    ],
  },
};
