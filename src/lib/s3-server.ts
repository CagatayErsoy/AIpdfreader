import AWS from "aws-sdk";
import fs from "fs";
import path from "path";

// Download a file from S3 and save it locally under /tmp
export async function downloadFromS3(file_key: string): Promise<string | null> {
  try {
    // Initialize S3 client with credentials and region
    // ⚠️ Using NEXT_PUBLIC_* env vars in frontend is unsafe.
    // This function should ideally run on the server (API route or Node script).
    const s3 = new AWS.S3({
      accessKeyId: process.env.NEXT_PUBLIC_S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.NEXT_PUBLIC_S3_SECRET_ACCESS_KEY,
      region: "us-west-2",
    });

    // Which file to download: bucket + object key
    const params = {
      Bucket: process.env.NEXT_PUBLIC_S3_BUCKET_NAME!,
      Key: file_key,
    };

    // Fetch the object from S3
    const obj = await s3.getObject(params).promise();

    // Create a unique local file path under /tmp
    // (/tmp is the only writable folder on serverless platforms like Vercel/Lambda)
    const filePath = path.join("/tmp", `pdf-${Date.now()}.pdf`);
    console.log(`Saving file to: ${filePath}`);

    // Save file contents (obj.Body is a Buffer with raw file data)
    fs.writeFileSync(filePath, obj.Body as Buffer);

    // Return the local path so caller can use the file
    return filePath;
  } catch (error) {
    console.error("❌ Error downloading from S3:", error);
    return null; // Fail gracefully
  }
}
