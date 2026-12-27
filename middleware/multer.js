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

const upload = multer({ storage });
upload.media = multer({ storage: mediaStorage, limits: { fileSize: 50 * 1024 * 1024 } });
upload.document = multer({ storage: docStorage, limits: { fileSize: 10 * 1024 * 1024 } });

module.exports = upload;
