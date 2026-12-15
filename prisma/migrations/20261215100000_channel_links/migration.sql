-- CreateTable
CREATE TABLE "channel_links" (
    "ref" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_links_pkey" PRIMARY KEY ("ref")
);

-- CreateIndex
CREATE INDEX "channel_links_user_id_idx" ON "channel_links"("user_id");

-- AddForeignKey
ALTER TABLE "channel_links" ADD CONSTRAINT "channel_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
