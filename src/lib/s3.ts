import AWS from "aws-sdk";

// Upload a file to S3
export async function uploadToS3(file: File) {
  try {
    // ⚠️ WARNING: Using NEXT_PUBLIC_* keys in frontend is unsafe in production
    // Keys here will be exposed in the client bundle
    AWS.config.update({
      accessKeyId: process.env.NEXT_PUBLIC_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.NEXT_PUBLIC_S3_SECRET_ACCESS_KEY,
    });

    // Create S3 client bound to the correct bucket and region
    const s3 = new AWS.S3({
      params: {
        Bucket: process.env.NEXT_PUBLIC_S3_BUCKET_NAME,
      },
      region: "us-west-2",
    });

    // Generate a unique key for this file inside the bucket
    // Example: uploads/1734678451780-myfile.pdf
    const file_key =
      "uploads/" + Date.now().toString() + "-" + file.name.replace(" ", "-");

    // Upload parameters: where and what to upload
    const params = {
      Bucket: process.env.NEXT_PUBLIC_S3_BUCKET_NAME!,
      Key: file_key,
      Body: file,
    };

    // Start upload with progress tracking
    const upload = s3
      .putObject(params)
      .on("httpUploadProgress", (evt) => {
        // Calculate percentage uploaded
        const percent = Math.round((evt.loaded / evt.total) * 100);
        console.log(`Uploading to S3... ${percent}%`);
      })
      .promise();

    // Wait for upload to finish
    await upload.then((data) => {
      console.log("✅ Successfully uploaded to S3:", file_key, data);
    });

    // Return key + original filename so caller can store it in DB
    return {
      file_key,
      file_name: file.name,
    };
  } catch (error) {
    console.error("❌ Error uploading to S3:", error);
  }
}

// Helper to get a public S3 URL for a given file key
// Note: Only works if the bucket/object is public
export function getS3Url(file_key: string) {
  return `https://${process.env.NEXT_PUBLIC_S3_BUCKET_NAME}.s3.us-west-2.amazonaws.com/${file_key}`;
}
