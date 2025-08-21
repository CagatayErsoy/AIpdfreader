"use client";
import { DrizzleChat } from "@/lib/db/schema";
import Link from "next/link";
import React, { useRef, useState } from "react";
import { Button } from "./ui/button";
import { MessageCircle, PlusCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import axios from "axios";

type Props = {
  chats: DrizzleChat[];
  chatId: number;
};

const ChatSideBar = ({ chats, chatId }: Props) => {
  const [loading, setLoading] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const activeItemRef = useRef<HTMLDivElement | null>(null);

  const handleMouseLeave = () => {
    if (activeItemRef.current) {
      activeItemRef.current.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }
  };
  const handleSubscription = async () => {
    try {
      setLoading(true);
      const response = await axios.get("/api/stripe");
      window.location.href = response.data.url;
    } catch (error) {
      console.log(error);
    } finally {
      setLoading(false);
    }
  };
  const DeleteChat = () => {};
  return (
    <div
      className="w-full  px-4 pt-7 pb-20 text-gray-200 bg-gray-900"
      ref={containerRef}
      onMouseLeave={handleMouseLeave}
    >
      <Link href="/">
        <Button className="w-full border-dashed border-white border">
          <PlusCircle className=" mr-2 w-4 h-4" />
          New Chat
        </Button>
      </Link>
      <div className="flex flex-col gap-2 mt-4">
        {chats.map((chat) => {
          const isActive = chat.id === chatId;
          return (
            <Link key={chat.id} href={`/chat/${chat.id}`}>
              <div
                ref={isActive ? activeItemRef : undefined}
                className={cn(
                  "rounded-lg p-3 text-slate-300 flex items-center scroll-mt-24", // scroll-mt-* helps align when centered
                  {
                    "bg-blue-600 text-white": isActive,
                    "hover:text-white": !isActive,
                  }
                )}
              >
                <MessageCircle className="mr-2" />
                <p className="w-full overflow-hidden text-sm truncate whitespace-nowrap text-ellipsis">
                  {chat.pdfName}
                </p>
                {/* Prevent the delete button from triggering the Link */}
                <Button
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    DeleteChat();
                  }}
                >
                  X
                </Button>
              </div>
            </Link>
          );
        })}
      </div>
      <div className="absolute bottom-4 left-4">
        <div className=" flex items-center gap-2 text-sm text-slate-500 flex-wrap">
          <Link href="/">Home</Link>
          <Link href="/">Source</Link>
        </div>
        <Button
          className="mt-2 text-white bg-slate700"
          disabled={loading}
          onClick={handleSubscription}
        >
          Upgrade to Pro
        </Button>
      </div>
    </div>
  );
};
export default ChatSideBar;
