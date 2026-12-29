const multer = require('multer');
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const cloudinary = require('../config/cloudinary');

const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  allowedFormats: ['jpg', 'png', 'jpeg', 'webp'],
  params: {
    folder: 'profile_pictures',
  },
});

const mediaStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: async (req, file) => ({
    folder: file.mimetype.startsWith('video/') ? 'property_videos' : 'property_images',
    resource_type: file.mimetype.startsWith('video/') ? 'video' : 'image',
    allowed_formats: file.mimetype.startsWith('video/')
      ? ['mp4', 'webm', 'mov']
      : ['jpg', 'png', 'jpeg', 'webp'],
  }),
});

const docStorage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'identity_documents',
    resource_type: 'auto',
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp', 'pdf'],
  },
});

const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB per image

const mediaFileFilter = (req, file, cb) => {
  if (file.fieldname === 'video') {
    if (ALLOWED_VIDEO_MIMES.has(file.mimetype)) return cb(null, true);
    const err = new Error('Video must be MP4, WebM, or MOV.');
    err.status = 400;
    return cb(err);
  }
  if (ALLOWED_IMAGE_MIMES.has(file.mimetype)) return cb(null, true);
  const err = new Error('Images must be JPG, PNG, or WebP.');
  err.status = 400;
  return cb(err);
};

const upload = multer({ storage });
upload.media = multer({
  storage: mediaStorage,
  fileFilter: mediaFileFilter,
  limits: { fileSize: 50 * 1024 * 1024 },
});
upload.document = multer({ storage: docStorage, limits: { fileSize: 10 * 1024 * 1024 } });
upload.MAX_IMAGE_BYTES = MAX_IMAGE_BYTES;
upload.ALLOWED_IMAGE_MIMES = ALLOWED_IMAGE_MIMES;

module.exports = upload;
